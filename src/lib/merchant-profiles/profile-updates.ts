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
import { supplierIsComplete } from "@/lib/openmeter/billing-supplier";
import type { ConnectDb } from "./account";
import { changeApp, MerchantConflictError } from "./app-link";
import { changeOwnerProfiles } from "./owner-profiles";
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

function ownProfile(ownerId: string, account: StripeAccountRef) {
  return and(
    eq(merchantProfiles.ownerUserId, ownerId),
    eq(merchantProfiles.stripeConnectedAccountId, account.accountId),
    eq(merchantProfiles.livemode, account.livemode),
  );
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
  return changeOwnerProfiles([ownerId], (tx, unusable) =>
    updateProfile(tx, unusable, ownProfile(ownerId, account), values),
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

function requireOwner(app: { ownerId: string }, ownerId: string): void {
  if (app.ownerId !== ownerId) {
    throw new MerchantConflictError(
      "This app moved to another developer account meanwhile",
    );
  }
}

/** A merchant profile by its owner and account, which a later change can name. */
export type MerchantRef = StripeAccountRef & { ownerId: string };

/**
 * The merchant a tax id for the app belongs to: its own on that plane (the active
 * one when omitted). Throws `MerchantConflictError` when it has none there: a tax
 * id belongs to a merchant, so it cannot wait for one. `ownerId` is who owned the
 * app when the caller was allowed to change it.
 */
export async function findTaxIdMerchant(
  appId: string,
  ownerId: string,
  livemode?: boolean,
): Promise<MerchantRef> {
  return changeApp(appId, async (tx, app, unusable) => {
    requireOwner(app, ownerId);
    const plane = livemode ?? app.billing.stripeLivemode;
    if (app.billing.stripeLivemode === plane && unusable.has(appId)) {
      throw new MerchantConflictError(
        "This Stripe account belongs to another developer account",
      );
    }
    const profile = await getAppProfile(appId, plane, tx);
    if (!profile) {
      throw new MerchantConflictError(
        `Connect a ${plane ? "live" : "sandbox"} Stripe account before saving a tax id`,
      );
    }
    return {
      ownerId,
      accountId: profile.stripeConnectedAccountId,
      livemode: plane,
    };
  });
}

/** Who pays for usage, as an app's billing row stores it. */
export type BillingChoice = Partial<
  Pick<
    typeof appBillingConfig.$inferInsert,
    "billingMode" | "endUserCap" | "openmeterMerchantBillingProfileId"
  >
>;

/**
 * Store who pays and the merchant's tax id together, or neither. `ownerId` is who
 * owned the app when the caller was allowed to change it: refused when the app has
 * another owner by now, or no account that can sell to its users. The tax
 * id is for every app on `merchant`, also if this app has left it since. Returns
 * the merchant whose tax id changed.
 */
export async function saveBillingChoice(
  { id: appId, ownerId }: { id: string; ownerId: string },
  choice: BillingChoice,
  tax?: { merchant: MerchantRef; taxId: string | null },
): Promise<ProfileUpdate | null> {
  return changeApp(appId, async (tx, app, unusable) => {
    requireOwner(app, ownerId);
    const saved =
      tax &&
      (await updateProfile(tx, unusable, ownProfile(ownerId, tax.merchant), {
        supplierTaxId: tax.taxId?.trim() || null,
      }));
    if (saved === null) {
      throw new MerchantConflictError(
        "This Stripe account moved to another developer account meanwhile",
      );
    }
    if (choice.billingMode === "merchant") {
      const profile = await getAppProfile(appId, app.billing.stripeLivemode, tx);
      if (
        unusable.has(appId) ||
        !profile?.stripeChargesEnabled ||
        !profile.stripeDetailsSubmitted ||
        !supplierIsComplete({
          country: profile.supplierCountry,
          name: profile.supplierName,
          taxId: profile.supplierTaxId,
          taxIdOnFileAtStripe: profile.supplierTaxIdOnFileAtStripe,
        })
      ) {
        throw new MerchantConflictError(
          "The app's Stripe account changed meanwhile. Try again.",
        );
      }
    }
    if (Object.keys(choice).length > 0) {
      await tx
        .update(appBillingConfig)
        .set({ ...choice, updatedAt: new Date().toISOString() })
        .where(eq(appBillingConfig.clientId, appId));
    }
    return saved ?? null;
  });
}
