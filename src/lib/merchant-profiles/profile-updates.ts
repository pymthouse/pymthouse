/**
 * Changes to a merchant profile, which reach every app linked to it.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db } from "@/db/index";
import { appStripeConnectAccounts, merchantProfiles } from "@/db/schema";
import { ensureAppProfiles, refreshAppConnect } from "./app-link";
import { adoptLegacyTaxId } from "./legacy-columns";
import type { MerchantProfile } from "./profiles";

/** A Stripe connected account and the plane it is on. */
export type StripeAccountRef = { accountId: string; livemode: boolean };

export type ProfileUpdate = {
  profile: MerchantProfile;
  /** Every app linked to the profile, on whichever plane is active. */
  appIds: string[];
};

/**
 * Change a profile and every app linked to it, in one transaction. Null when
 * the account has no profile on that plane.
 *
 * Locks the profile, then each app's billing row in id order. Code that starts
 * from one app's row must not update a profile it did not just create, or the
 * two could deadlock.
 */
async function updateProfile(
  account: StripeAccountRef,
  values: PgUpdateSetSource<typeof merchantProfiles>,
): Promise<ProfileUpdate | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(merchantProfiles)
      .where(
        and(
          eq(merchantProfiles.stripeConnectedAccountId, account.accountId),
          eq(merchantProfiles.livemode, account.livemode),
        ),
      )
      .for("no key update");
    if (!current) {
      return null;
    }
    await adoptLegacyTaxId(tx, current);
    const [profile] = await tx
      .update(merchantProfiles)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(eq(merchantProfiles.id, current.id))
      .returning();
    const links = await tx
      .select({ appId: appStripeConnectAccounts.clientId })
      .from(appStripeConnectAccounts)
      .where(eq(appStripeConnectAccounts.merchantProfileId, profile.id))
      .orderBy(asc(appStripeConnectAccounts.clientId));
    for (const { appId } of links) {
      await refreshAppConnect(tx, appId);
    }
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
  account: StripeAccountRef,
  flags: AccountFlags,
) {
  const ready = flags.chargesEnabled && flags.detailsSubmitted;
  return updateProfile(account, {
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
  account: StripeAccountRef,
  supplier: ProfileSupplier,
) {
  const known = Object.fromEntries(
    Object.entries(supplier).filter(([, value]) => value !== null),
  );
  return updateProfile(account, {
    ...known,
    supplierSyncedAt: new Date().toISOString(),
  });
}

/** Store the tax id the developer typed. */
export async function saveSupplierTaxId(
  account: StripeAccountRef,
  taxId: string | null,
) {
  return updateProfile(account, { supplierTaxId: taxId });
}

/**
 * Run `save` for an account `appId` uses. When older code stored the account
 * without a profile, make the profile and run it again.
 */
export async function saveForApp(
  appId: string,
  save: () => Promise<ProfileUpdate | null>,
): Promise<ProfileUpdate | null> {
  const saved = await save();
  if (saved?.appIds.includes(appId)) {
    return saved;
  }
  await ensureAppProfiles(appId);
  return save();
}
