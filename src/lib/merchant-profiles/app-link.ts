/**
 * Which merchant profile an app uses on each Stripe plane, and which plane is
 * active.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import {
  platformDefaultApplicationFeeBps,
  platformDefaultEndUserCap,
} from "@/lib/billing/platform-billing-defaults";
import type { StripeOnboardingMethod } from "@/lib/stripe/connect-accounts";
import type { ConnectDb } from "./account";
import { changeOwnerProfiles, getAppOwnerId } from "./owner-profiles";
import {
  clearAppProfile,
  findOrCreateProfile,
  getProfileByAccount,
  setAppProfile,
} from "./profiles";

type AppRow = {
  ownerId: string;
  name: string;
  billing: typeof appBillingConfig.$inferSelect;
};

/**
 * The app or its merchant is not, or no longer, in a state that allows the
 * change. Nothing was changed, and the caller can be told why.
 */
export class MerchantConflictError extends Error {
  readonly status = 409;
}

/** Lock the billing row and the app itself, including against older owner transfers. */
export async function loadAppForUpdate(
  tx: ConnectDb,
  appId: string,
  ownerId: string,
): Promise<AppRow> {
  await tx
    .insert(appBillingConfig)
    .values({
      id: uuidv4(),
      clientId: appId,
      endUserCap: platformDefaultEndUserCap(),
      applicationFeeBps: platformDefaultApplicationFeeBps(),
    })
    .onConflictDoNothing({ target: appBillingConfig.clientId });
  const [app] = await tx
    .select({
      ownerId: developerApps.ownerId,
      name: developerApps.name,
      billing: appBillingConfig,
    })
    .from(appBillingConfig)
    .innerJoin(developerApps, eq(appBillingConfig.clientId, developerApps.id))
    .where(eq(developerApps.id, appId))
    .for("no key update");
  if (app?.ownerId !== ownerId) {
    throw new MerchantConflictError(
      "This app moved to another developer account meanwhile",
    );
  }
  return app;
}

/** `changeOwnerProfiles` for one app. Name any owner besides the app's. */
export async function changeApp<T>(
  target: string | { id: string; ownerId: string },
  change: (tx: ConnectDb, app: AppRow, unusable: Set<string>) => Promise<T>,
  otherOwnerIds: string[] = [],
): Promise<T> {
  const { id: appId, ownerId } =
    typeof target === "string"
      ? { id: target, ownerId: await getAppOwnerId(target) }
      : target;
  return changeOwnerProfiles(
    [ownerId, ...otherOwnerIds],
    async (tx, unusable) => {
      const app = await loadAppForUpdate(tx, appId, ownerId);
      return change(tx, app, unusable);
    },
  );
}

/** Make the plane active. The app then uses its own account there, or none. */
export async function setActivePlane(
  tx: ConnectDb,
  { billing }: AppRow,
  livemode: boolean,
  unusable: Set<string>,
): Promise<void> {
  const appId = billing.clientId;
  if (unusable.has(appId) && billing.stripeLivemode !== livemode) {
    // The billing row can be all that says the app was on a previous owner's
    // account, and payments made there must still be credited. The link keeps
    // that: it does not let the app use another owner's profile.
    const left = await getProfileByAccount(
      billing.stripeConnectedAccountId?.trim() ?? "",
      tx,
    );
    if (left?.livemode === billing.stripeLivemode) {
      await setAppProfile(tx, appId, left);
    }
  }
  await tx
    .update(appBillingConfig)
    .set({ stripeLivemode: livemode, updatedAt: new Date().toISOString() })
    .where(eq(appBillingConfig.clientId, appId));
  unusable.delete(appId);
}

/**
 * Link the app to the account on that plane and make the plane active. Replaces
 * the plane's previous account. Throws when the account is not the app owner's
 * to use.
 */
export async function linkAppToAccount(input: {
  appId: string;
  accountId: string;
  livemode: boolean;
  onboardingMethod: StripeOnboardingMethod;
}): Promise<void> {
  const { appId, accountId, livemode } = input;
  await changeApp(appId, async (tx, app, unusable) => {
    const profile = await findOrCreateProfile(
      tx,
      { ownerId: app.ownerId, label: app.name },
      { accountId, livemode },
      { stripeOnboardingMethod: input.onboardingMethod },
    );
    if (!profile) {
      throw new Error(
        "This Stripe account belongs to another developer account or the other Stripe mode",
      );
    }
    await setAppProfile(tx, appId, profile);
    await setActivePlane(tx, app, livemode, unusable);
  });
}

/** Make `livemode` the app's active plane. False when it already was. */
export async function activateAppPlane(
  appId: string,
  livemode: boolean,
): Promise<boolean> {
  return changeApp(appId, async (tx, app, unusable) => {
    if (app.billing.stripeLivemode === livemode) {
      return false;
    }
    await setActivePlane(tx, app, livemode, unusable);
    return true;
  });
}

/**
 * Remove the app's link on its active plane (disconnect). The other plane, the
 * profile and the Stripe account are untouched.
 */
export async function disconnectActiveMerchantAccount(
  appId: string,
): Promise<void> {
  await changeApp(appId, async (tx, app, unusable) => {
    await clearAppProfile(tx, appId, app.billing.stripeLivemode);
    // Connecting OpenMeter's Stripe app sets it without any account.
    await tx
      .update(appBillingConfig)
      .set({ connectedAt: null })
      .where(eq(appBillingConfig.clientId, appId));
    unusable.delete(appId);
  });
}

/**
 * Give the app, and the profiles it uses, to a new owner. False, and nothing
 * changed, when another app uses one of them too, or when the app stores a
 * third owner's account: it would collect on somebody else's account.
 */
export async function handAppToOwner(
  appId: string,
  newOwnerId: string,
): Promise<boolean> {
  const handOver = async (
    tx: ConnectDb,
    app: AppRow,
    unusable: Set<string>,
  ) => {
    const links = await tx
      .select({
        accountId: appStripeConnectAccounts.stripeConnectedAccountId,
        livemode: appStripeConnectAccounts.livemode,
      })
      .from(appStripeConnectAccounts)
      .where(eq(appStripeConnectAccounts.clientId, appId));
    // Older code can have replaced the active account and left the link to the
    // one before, which the app no longer uses: that one stays with its owner.
    const active = app.billing.stripeConnectedAccountId?.trim();
    const used = links.filter(
      (link) => !active || link.livemode !== app.billing.stripeLivemode,
    );
    const accountIds = [
      ...(active ? [active] : []),
      ...used.map((link) => link.accountId.trim()),
    ];
    const profiles = await tx
      .select()
      .from(merchantProfiles)
      .where(inArray(merchantProfiles.stripeConnectedAccountId, accountIds));
    const moving = profiles.filter(
      (profile) => profile.ownerUserId !== newOwnerId,
    );
    if (moving.some((profile) => profile.ownerUserId !== app.ownerId)) {
      return false;
    }
    const profileIds = moving.map((profile) => profile.id);
    const others = await tx
      .select({ id: appStripeConnectAccounts.id })
      .from(appStripeConnectAccounts)
      .where(
        and(
          inArray(appStripeConnectAccounts.merchantProfileId, profileIds),
          ne(appStripeConnectAccounts.clientId, appId),
        ),
      )
      .limit(1);
    if (others.length > 0) {
      return false;
    }
    const updatedAt = new Date().toISOString();
    await tx
      .update(merchantProfiles)
      .set({ ownerUserId: newOwnerId, updatedAt })
      .where(inArray(merchantProfiles.id, profileIds));
    await tx
      .update(developerApps)
      .set({ ownerId: newOwnerId, updatedAt })
      .where(eq(developerApps.id, appId));
    // Older code can have moved the app and left its profile behind. Back with
    // that profile's owner, the app uses it again.
    for (const profile of profiles) {
      if (profile.ownerUserId === newOwnerId) {
        await setAppProfile(tx, appId, profile);
      }
    }
    unusable.delete(appId);
    return true;
  };
  return changeApp(appId, handOver, [newOwnerId]);
}
