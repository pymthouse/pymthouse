/**
 * Rows of `merchant_profiles` and the app links to them
 * (`app_stripe_connect_accounts`). Change them only inside
 * `changeOwnerProfiles` (`owner-profiles.ts`).
 */
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import { appStripeConnectAccounts, merchantProfiles } from "@/db/schema";
import type { ConnectDb } from "./account";

export type MerchantProfile = typeof merchantProfiles.$inferSelect;

/** A Stripe connected account and the plane it is on. */
export type StripeAccountRef = { accountId: string; livemode: boolean };

/**
 * Joins an app's link to its profile, but only where that profile is the owner's
 * and for the stored account and plane: older code can give an app to a new
 * owner, or store another account, and leave the link's profile as it was.
 */
export function linkedProfileOf(ownerId: string) {
  return and(
    eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
    eq(merchantProfiles.ownerUserId, ownerId),
    eq(merchantProfiles.livemode, appStripeConnectAccounts.livemode),
    eq(
      merchantProfiles.stripeConnectedAccountId,
      appStripeConnectAccounts.stripeConnectedAccountId,
    ),
  );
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
 * has none. A profile that exists only takes the tax id, if it has none yet.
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
  if (profile.supplierTaxId || !initial.supplierTaxId) {
    return profile;
  }
  const [filled] = await tx
    .update(merchantProfiles)
    .set({ supplierTaxId: initial.supplierTaxId })
    .where(eq(merchantProfiles.id, profile.id))
    .returning();
  return filled;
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
