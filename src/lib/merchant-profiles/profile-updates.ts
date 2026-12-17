/**
 * Changes to a merchant profile, which reach every app linked to it.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  appStripeConnectAccounts,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";
import { changeApp } from "./app-link";
import { changeOwnerProfiles } from "./owner-profiles";
import {
  linkedProfileOf,
  type MerchantProfile,
  type StripeAccountRef,
} from "./profiles";

export type ProfileUpdate = {
  profile: MerchantProfile;
  /** Every app linked to the profile, on whichever plane is active. */
  appIds: string[];
};

async function updateProfile(
  tx: ConnectDb,
  profileWhere: SQL | undefined,
  values: PgUpdateSetSource<typeof merchantProfiles>,
): Promise<ProfileUpdate | null> {
  const [profile] = await tx
    .update(merchantProfiles)
    .set({ ...values, updatedAt: new Date().toISOString() })
    .where(profileWhere)
    .returning();
  if (!profile) {
    return null;
  }
  const links = await tx
    .select({ appId: appStripeConnectAccounts.clientId })
    .from(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.merchantProfileId, profile.id));
  return { profile, appIds: links.map((link) => link.appId) };
}

/**
 * Change the owner's profile for the account, and so every app on it. Null when
 * the owner has no such profile.
 */
async function updateAccountProfile(
  ownerId: string,
  account: StripeAccountRef,
  values: PgUpdateSetSource<typeof merchantProfiles>,
): Promise<ProfileUpdate | null> {
  return changeOwnerProfiles([ownerId], (tx) =>
    updateProfile(
      tx,
      and(
        eq(merchantProfiles.ownerUserId, ownerId),
        eq(merchantProfiles.stripeConnectedAccountId, account.accountId),
        eq(merchantProfiles.livemode, account.livemode),
      ),
      values,
    ),
  );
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
  return updateAccountProfile(ownerId, account, {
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
  return updateAccountProfile(ownerId, account, {
    ...known,
    supplierSyncedAt: new Date().toISOString(),
  });
}

/** The app has no account of its own to store the value on. */
export class NoMerchantAccountError extends Error {
  readonly status = 409;
}

/**
 * Store the tax id the developer typed, on the merchant the app uses on that
 * plane (the active one when omitted). Throws `NoMerchantAccountError` when it
 * has none there: a tax id belongs to a merchant, so it cannot wait for one.
 */
export async function saveAppTaxId(
  appId: string,
  taxId: string | null,
  livemode?: boolean,
): Promise<ProfileUpdate> {
  return changeApp(appId, async (tx, app, unusable) => {
    const plane = livemode ?? app.billing.stripeLivemode;
    if (app.billing.stripeLivemode === plane && unusable.has(appId)) {
      throw new NoMerchantAccountError(
        "This Stripe account belongs to another developer account",
      );
    }
    const [link] = await tx
      .select({ profileId: merchantProfiles.id })
      .from(appStripeConnectAccounts)
      .innerJoin(merchantProfiles, linkedProfileOf(app.ownerId))
      .where(
        and(
          eq(appStripeConnectAccounts.clientId, appId),
          eq(appStripeConnectAccounts.livemode, plane),
        ),
      );
    const saved =
      link &&
      (await updateProfile(tx, eq(merchantProfiles.id, link.profileId), {
        supplierTaxId: taxId,
      }));
    if (!saved) {
      throw new NoMerchantAccountError(
        `Connect a ${plane ? "live" : "sandbox"} Stripe account before saving a tax id`,
      );
    }
    return saved;
  });
}
