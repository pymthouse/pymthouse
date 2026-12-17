/**
 * Changes to a merchant profile, which reach every app linked to it.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";
import { changeApp } from "./app-link";
import { changeOwnerProfiles, listAccountAppOwnerIds } from "./owner-profiles";
import {
  getAppProfile,
  ownLinkedProfile,
  type MerchantProfile,
  type StripeAccountRef,
} from "./profiles";

export type ProfileUpdate = {
  profile: MerchantProfile;
  /** Every app that uses the profile, on whichever plane is active. */
  appIds: string[];
};

/** `unusable` is the set `changeOwnerProfiles` gives. */
async function updateProfile(
  tx: ConnectDb,
  unusable: ReadonlySet<string>,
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
    .select({
      appId: appStripeConnectAccounts.clientId,
      activeLivemode: appBillingConfig.stripeLivemode,
    })
    .from(appStripeConnectAccounts)
    .innerJoin(
      developerApps,
      eq(developerApps.id, appStripeConnectAccounts.clientId),
    )
    .innerJoin(
      appBillingConfig,
      eq(appBillingConfig.clientId, appStripeConnectAccounts.clientId),
    )
    .innerJoin(merchantProfiles, ownLinkedProfile)
    .where(eq(merchantProfiles.id, profile.id));
  // On its active plane, an unusable app is on another account than it links to.
  const usedBy = links.filter(
    (link) =>
      link.activeLivemode !== profile.livemode || !unusable.has(link.appId),
  );
  return { profile, appIds: usedBy.map((link) => link.appId) };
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
  // Older code can have given an app on the account to another owner. Naming
  // that owner too keeps the app from charging on an account it cannot follow.
  const appOwnerIds = await listAccountAppOwnerIds(account.accountId);
  return changeOwnerProfiles([ownerId, ...appOwnerIds], (tx, unusable) =>
    updateProfile(
      tx,
      unusable,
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

/** A merchant profile by its owner and account, which a later change can name. */
export type MerchantRef = StripeAccountRef & { ownerId: string };

/**
 * The merchant a tax id for the app belongs to: its own on that plane (the active
 * one when omitted). Throws `NoMerchantAccountError` when it has none there: a tax
 * id belongs to a merchant, so it cannot wait for one.
 */
export async function findTaxIdMerchant(
  appId: string,
  livemode?: boolean,
): Promise<MerchantRef> {
  return changeApp(appId, async (tx, app, unusable) => {
    const plane = livemode ?? app.billing.stripeLivemode;
    if (app.billing.stripeLivemode === plane && unusable.has(appId)) {
      throw new NoMerchantAccountError(
        "This Stripe account belongs to another developer account",
      );
    }
    const profile = await getAppProfile(appId, plane, tx);
    if (!profile) {
      throw new NoMerchantAccountError(
        `Connect a ${plane ? "live" : "sandbox"} Stripe account before saving a tax id`,
      );
    }
    return {
      ownerId: app.ownerId,
      accountId: profile.stripeConnectedAccountId,
      livemode: plane,
    };
  });
}

/**
 * Store the tax id the developer typed, for every app on the merchant. It is for
 * that merchant even if the app has moved to another one since.
 */
export async function saveMerchantTaxId(
  merchant: MerchantRef,
  taxId: string | null,
): Promise<ProfileUpdate> {
  const saved = await updateAccountProfile(merchant.ownerId, merchant, {
    supplierTaxId: taxId,
  });
  if (!saved) {
    throw new NoMerchantAccountError(
      "This Stripe account moved to another developer account meanwhile",
    );
  }
  return saved;
}
