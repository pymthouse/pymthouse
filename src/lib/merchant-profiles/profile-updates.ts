/**
 * Changes to a merchant profile, which reach every app linked to it.
 */
import { and, eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { appStripeConnectAccounts, merchantProfiles } from "@/db/schema";
import { changeOwnerProfiles } from "./owner-profiles";
import type { MerchantProfile, StripeAccountRef } from "./profiles";

export type ProfileUpdate = {
  profile: MerchantProfile;
  /** Every app linked to the profile, on whichever plane is active. */
  appIds: string[];
};

/**
 * Change the owner's profile for the account, and so every app on it. Null when
 * the owner has no such profile.
 */
async function updateProfile(
  ownerId: string,
  account: StripeAccountRef,
  values: PgUpdateSetSource<typeof merchantProfiles>,
): Promise<ProfileUpdate | null> {
  return changeOwnerProfiles(ownerId, async (tx) => {
    const [profile] = await tx
      .update(merchantProfiles)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(merchantProfiles.ownerUserId, ownerId),
          eq(merchantProfiles.stripeConnectedAccountId, account.accountId),
          eq(merchantProfiles.livemode, account.livemode),
        ),
      )
      .returning();
    if (!profile) {
      return null;
    }
    const links = await tx
      .select({ appId: appStripeConnectAccounts.clientId })
      .from(appStripeConnectAccounts)
      .where(eq(appStripeConnectAccounts.merchantProfileId, profile.id));
    return { profile, appIds: links.map((link) => link.appId) };
  });
}

export type AccountFlags = {
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
};

/** Store what Stripe says the account can do. */
export async function saveAccountFlags(
  ownerId: string,
  account: StripeAccountRef,
  flags: AccountFlags,
) {
  const ready = flags.chargesEnabled && flags.detailsSubmitted;
  return updateProfile(ownerId, account, {
    stripeChargesEnabled: flags.chargesEnabled,
    stripePayoutsEnabled: flags.payoutsEnabled,
    stripeDetailsSubmitted: flags.detailsSubmitted,
    // The first time it was ready, kept if Stripe later restricts it.
    ...(ready
      ? {
          connectedAt: sql`COALESCE(${merchantProfiles.connectedAt}, ${new Date().toISOString()})`,
        }
      : {}),
  });
}

export type ProfileSupplier = Pick<
  MerchantProfile,
  | "supplierCountry"
  | "supplierName"
  | "supplierBusinessType"
  | "supplierAddressLine1"
  | "supplierAddressLine2"
  | "supplierAddressCity"
  | "supplierAddressState"
  | "supplierAddressPostalCode"
  | "supplierTaxIdOnFileAtStripe"
>;

/**
 * Store the seller details Stripe has. A detail Stripe left out (null) keeps
 * its stored value. Never touches the tax id the developer typed.
 */
export async function saveStripeSupplier(
  ownerId: string,
  account: StripeAccountRef,
  supplier: ProfileSupplier,
) {
  const known = Object.fromEntries(
    Object.entries(supplier).filter(([, value]) => value !== null),
  );
  return updateProfile(ownerId, account, {
    ...known,
    supplierSyncedAt: new Date().toISOString(),
  });
}

/** Store the tax id the developer typed. */
export async function saveSupplierTaxId(
  ownerId: string,
  account: StripeAccountRef,
  taxId: string | null,
) {
  return updateProfile(ownerId, account, { supplierTaxId: taxId });
}
