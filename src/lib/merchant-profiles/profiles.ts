/**
 * Rows of `merchant_profiles` and the app links to them
 * (`app_stripe_connect_accounts`). To change one, use `app-link.ts` (one app)
 * or `profile-updates.ts` (the profile, for every app on it).
 */
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";

export type MerchantProfile = typeof merchantProfiles.$inferSelect;

type NewProfileColumns = Omit<
  typeof merchantProfiles.$inferInsert,
  "id" | "ownerUserId" | "label" | "livemode" | "stripeConnectedAccountId"
>;

/**
 * The profile for `accountId`, created for the app's owner when there is none.
 * Throws when the account belongs to another owner or to the other plane: an
 * app must never collect on somebody else's account.
 */
export async function ensureMerchantProfile(
  exec: ConnectDb,
  input: {
    appId: string;
    accountId: string;
    livemode: boolean;
    /** What is known about the account; ignored when the profile exists. */
    initial: NewProfileColumns;
  },
): Promise<MerchantProfile> {
  const [app] = await exec
    .select({ ownerId: developerApps.ownerId, name: developerApps.name })
    .from(developerApps)
    .where(eq(developerApps.id, input.appId))
    .limit(1);
  if (!app) {
    throw new Error("App not found");
  }
  await exec
    .insert(merchantProfiles)
    .values({
      ...input.initial,
      id: uuidv4(),
      ownerUserId: app.ownerId,
      label: app.name,
      livemode: input.livemode,
      stripeConnectedAccountId: input.accountId,
    })
    .onConflictDoNothing({ target: merchantProfiles.stripeConnectedAccountId });
  const profile = await getProfileByAccount(input.accountId, exec);
  if (!profile) {
    throw new Error("Merchant profile could not be stored");
  }
  if (profile.ownerUserId !== app.ownerId) {
    throw new Error("This Stripe account belongs to another developer account");
  }
  if (profile.livemode !== input.livemode) {
    throw new Error("This Stripe account belongs to the other Stripe mode");
  }
  return profile;
}

export async function getProfileByAccount(
  accountId: string,
  exec: ConnectDb = db,
): Promise<MerchantProfile | null> {
  const rows = await exec
    .select()
    .from(merchantProfiles)
    .where(eq(merchantProfiles.stripeConnectedAccountId, accountId))
    .limit(1);
  return rows[0] ?? null;
}

/** Give a profile with no tax id the one typed on an app about to use it. */
export async function fillMissingTaxId(
  tx: ConnectDb,
  accountId: string,
  appId: string,
): Promise<void> {
  const [app] = await tx
    .select({ taxId: appBillingConfig.supplierTaxId })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, appId))
    .limit(1);
  if (!app?.taxId) {
    return;
  }
  await tx
    .update(merchantProfiles)
    .set({ supplierTaxId: app.taxId })
    .where(
      and(
        eq(merchantProfiles.stripeConnectedAccountId, accountId),
        isNull(merchantProfiles.supplierTaxId),
      ),
    );
}

/** Point one plane of the app at `profile`. */
export async function setAppProfile(
  tx: ConnectDb,
  appId: string,
  profile: MerchantProfile,
): Promise<void> {
  const link = {
    merchantProfileId: profile.id,
    stripeConnectedAccountId: profile.stripeConnectedAccountId,
    updatedAt: new Date().toISOString(),
  };
  await tx
    .insert(appStripeConnectAccounts)
    .values({
      id: uuidv4(),
      clientId: appId,
      livemode: profile.livemode,
      ...link,
    })
    .onConflictDoUpdate({
      target: [
        appStripeConnectAccounts.clientId,
        appStripeConnectAccounts.livemode,
      ],
      set: link,
    });
}

/**
 * Give the profiles `appId` uses to a new owner, with the app. False, and
 * nothing changed, when another app uses one too: it would be left collecting
 * on somebody else's account.
 */
export async function handAppProfilesToOwner(
  tx: ConnectDb,
  appId: string,
  ownerUserId: string,
): Promise<boolean> {
  const profiles = await tx
    .select({ id: merchantProfiles.id })
    .from(merchantProfiles)
    .innerJoin(
      appStripeConnectAccounts,
      eq(appStripeConnectAccounts.merchantProfileId, merchantProfiles.id),
    )
    .where(eq(appStripeConnectAccounts.clientId, appId))
    .orderBy(asc(merchantProfiles.id))
    // Also stops another app from being linked meanwhile.
    .for("update", { of: merchantProfiles });
  const ids = profiles.map((profile) => profile.id);
  if (ids.length === 0) {
    return true;
  }
  const others = await tx
    .select({ id: appStripeConnectAccounts.id })
    .from(appStripeConnectAccounts)
    .where(
      and(
        inArray(appStripeConnectAccounts.merchantProfileId, ids),
        ne(appStripeConnectAccounts.clientId, appId),
      ),
    )
    .limit(1);
  if (others.length > 0) {
    return false;
  }
  await tx
    .update(merchantProfiles)
    .set({ ownerUserId, updatedAt: new Date().toISOString() })
    .where(inArray(merchantProfiles.id, ids));
  return true;
}
