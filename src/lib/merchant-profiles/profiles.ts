/**
 * Rows of `merchant_profiles` and the app links to them
 * (`app_stripe_connect_accounts`). Change them only inside
 * `changeOwnerProfiles` (`owner-profiles.ts`).
 */
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import {
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";

export type MerchantProfile = typeof merchantProfiles.$inferSelect;

/** A Stripe connected account and the plane it is on. */
export type StripeAccountRef = { accountId: string; livemode: boolean };

/**
 * Joins an app and its link to the link's profile, but only where that profile is
 * the app owner's and for the stored account and plane: older code can give an app
 * to a new owner, or store another account, and leave the link's profile as it was.
 */
export const ownLinkedProfile = and(
  eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
  eq(merchantProfiles.ownerUserId, developerApps.ownerId),
  eq(merchantProfiles.livemode, appStripeConnectAccounts.livemode),
  eq(
    merchantProfiles.stripeConnectedAccountId,
    appStripeConnectAccounts.stripeConnectedAccountId,
  ),
);

/** The profile the app uses on one plane, if it is its owner's. */
export async function getAppProfile(
  appId: string,
  livemode: boolean,
  exec: ConnectDb = db,
): Promise<MerchantProfile | null> {
  const [row] = await exec
    .select({ profile: merchantProfiles })
    .from(appStripeConnectAccounts)
    .innerJoin(
      developerApps,
      eq(developerApps.id, appStripeConnectAccounts.clientId),
    )
    .innerJoin(merchantProfiles, ownLinkedProfile)
    .where(
      and(
        eq(appStripeConnectAccounts.clientId, appId),
        eq(appStripeConnectAccounts.livemode, livemode),
      ),
    )
    .limit(1);
  return row?.profile ?? null;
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

/**
 * The owner's profile for the account, created from `initial` when the account
 * has none.
 * Null when the account is another owner's, or is on the other plane.
 */
export async function findOrCreateProfile(
  tx: ConnectDb,
  owner: { ownerId: string; label: string },
  account: StripeAccountRef,
  initial: Partial<MerchantProfile>,
): Promise<MerchantProfile | null> {
  const [created] = await tx
    .insert(merchantProfiles)
    .values({
      ...initial,
      id: uuidv4(),
      ownerUserId: owner.ownerId,
      label: owner.label,
      livemode: account.livemode,
      stripeConnectedAccountId: account.accountId,
    })
    .onConflictDoNothing({ target: merchantProfiles.stripeConnectedAccountId })
    .returning();
  const profile = created ?? (await getProfileByAccount(account.accountId, tx));
  if (
    profile?.ownerUserId !== owner.ownerId ||
    profile.livemode !== account.livemode
  ) {
    return null;
  }
  return profile;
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

/** Remove the app's link on one plane. The profile stays. */
export async function clearAppProfile(
  tx: ConnectDb,
  appId: string,
  livemode: boolean,
): Promise<void> {
  await tx
    .delete(appStripeConnectAccounts)
    .where(
      and(
        eq(appStripeConnectAccounts.clientId, appId),
        eq(appStripeConnectAccounts.livemode, livemode),
      ),
    );
}
