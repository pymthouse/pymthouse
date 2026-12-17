/**
 * Which merchant profile an app uses on each Stripe plane, and which plane is
 * active.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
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
import {
  ensureProviderAdminMembership,
  removeProviderAdminMembership,
} from "@/lib/provider-apps";
import type { ConnectDb } from "./account";
import { changeOwnerProfiles, getAppOwnerId } from "./owner-profiles";
import {
  clearAppProfile,
  findOrCreateProfile,
  getAppProfile,
  getProfileByAccount,
  setAppProfile,
  type StripeAccountRef,
} from "./profiles";

/** The app and its owner at authorization time, including for platform admins. */
export type MerchantApp = { id: string; ownerId: string };

type AppRow = Pick<
  typeof developerApps.$inferSelect,
  "ownerId" | "name" | "balanceAuthority" | "isPlatformDefault"
> & {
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
  reconciled?: Set<string>,
): Promise<AppRow> {
  const [created] = await tx
    .insert(appBillingConfig)
    .values({
      id: uuidv4(),
      clientId: appId,
      endUserCap: platformDefaultEndUserCap(),
      applicationFeeBps: platformDefaultApplicationFeeBps(),
    })
    .onConflictDoNothing({ target: appBillingConfig.clientId })
    .returning({ id: appBillingConfig.id });
  if (created) reconciled?.add(created.id);
  const [app] = await tx
    .select({
      ownerId: developerApps.ownerId,
      name: developerApps.name,
      balanceAuthority: developerApps.balanceAuthority,
      isPlatformDefault: developerApps.isPlatformDefault,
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
  if (reconciled && !reconciled.has(app.billing.id)) {
    // Older code inserted this app's first account after the import. Retry
    // against that account instead of replacing it with an empty profile.
    throw new MerchantConflictError(
      "The app's Stripe account changed meanwhile. Try again.",
    );
  }
  return app;
}

/** `changeOwnerProfiles` for one app. Name any owner besides the app's. */
export async function changeApp<T>(
  target: string | MerchantApp,
  change: (tx: ConnectDb, app: AppRow, unusable: Set<string>) => Promise<T>,
  otherOwnerIds: string[] = [],
): Promise<T> {
  const { id: appId, ownerId } =
    typeof target === "string"
      ? { id: target, ownerId: await getAppOwnerId(target) }
      : target;
  return changeOwnerProfiles(
    [ownerId, ...otherOwnerIds],
    async (tx, unusable, reconciled) => {
      const app = await loadAppForUpdate(tx, appId, ownerId, reconciled);
      return change(tx, app, unusable);
    },
  );
}

/** Check both sides of Stripe I/O without holding database locks over the network. */
export async function issueMerchantLink(
  app: MerchantApp,
  account: StripeAccountRef,
  issue: () => Promise<string>,
): Promise<string> {
  const verify = () =>
    db.transaction(async (tx) => {
      const { billing } = await loadAppForUpdate(tx, app.id, app.ownerId);
      const profile = await getProfileByAccount(account.accountId, tx);
      // Older code can have written the active account without a profile.
      if (
        billing.stripeLivemode !== account.livemode ||
        billing.stripeConnectedAccountId?.trim() !== account.accountId ||
        (profile &&
          (profile.ownerUserId !== app.ownerId ||
            profile.livemode !== account.livemode))
      ) {
        throw new MerchantConflictError(
          "The app's Stripe account changed meanwhile. Try again.",
        );
      }
    });
  await verify();
  const url = await issue();
  await verify();
  return url;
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
  ownerId: string;
  /** A first Connect must not replace an account linked while Stripe answered. */
  requireEmptyPlane?: boolean;
  accountId: string;
  livemode: boolean;
  onboardingMethod: StripeOnboardingMethod;
}): Promise<void> {
  const { appId, ownerId, accountId, livemode } = input;
  await changeApp({ id: appId, ownerId }, async (tx, app, unusable) => {
    if (
      input.requireEmptyPlane &&
      (app.billing.stripeLivemode !== livemode ||
        (await getAppProfile(appId, livemode, tx)))
    ) {
      throw new MerchantConflictError(
        "The app's Stripe account changed meanwhile. Try again.",
      );
    }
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
 * Move the app, its owner's membership and its profiles together. The caller
 * supplies the owner whose balance it checked. Return false if another app
 * uses a profile or the app stores a third owner's account.
 */
export async function handAppToOwner(
  target: MerchantApp,
  newOwnerId: string,
): Promise<boolean> {
  const appId = target.id;
  const handOver = async (
    tx: ConnectDb,
    app: AppRow,
    unusable: Set<string>,
  ) => {
    if (app.balanceAuthority === "m4" || app.isPlatformDefault === 1) {
      throw new MerchantConflictError("This app can no longer be reassigned.");
    }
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
    await removeProviderAdminMembership(app.ownerId, appId, tx);
    await ensureProviderAdminMembership(newOwnerId, appId, tx);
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
  return changeApp(target, handOver, [newOwnerId]);
}
