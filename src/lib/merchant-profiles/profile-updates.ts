/**
 * Changes to a merchant profile, which reach every app linked to it.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db } from "@/db/index";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import { supplierIsComplete } from "@/lib/openmeter/billing-supplier";
import type { ConnectDb } from "./account";
import {
  changeApp,
  loadAppForUpdate,
  MerchantConflictError,
  setActivePlane,
} from "./app-link";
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
): Promise<StripeAccountRef> {
  return changeApp({ id: appId, ownerId }, async (tx, app, unusable) => {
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
      accountId: profile.stripeConnectedAccountId,
      livemode: plane,
    };
  });
}

/** Validated PATCH fields. Only the billing row stores the app-wide settings. */
export type BillingPatchFields = {
  billingMode?: "owner_rollup" | "merchant";
  endUserCap?: number;
  progressiveBilling?: boolean;
  invoiceLeadUsdMicros?: string | null;
  softNegativeUsdMicros?: string | null;
  applicationFeeBps?: number;
  stripeLivemode?: boolean;
  supplierTaxId?: string | null;
};

function canSell(profile: MerchantProfile, taxId: string | null | undefined) {
  return (
    profile.stripeChargesEnabled &&
    profile.stripeDetailsSubmitted &&
    supplierIsComplete({
      country: profile.supplierCountry,
      name: profile.supplierName,
      taxId: taxId === undefined ? profile.supplierTaxId : taxId,
      taxIdOnFileAtStripe: profile.supplierTaxIdOnFileAtStripe,
    })
  );
}

async function saveSettings(
  tx: ConnectDb,
  appId: string,
  settings: Omit<BillingPatchFields, "stripeLivemode" | "supplierTaxId">,
) {
  if (Object.keys(settings).length === 0) return;
  const sharedProfileId =
    process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID?.trim();
  await tx
    .update(appBillingConfig)
    .set({
      ...settings,
      ...(settings.billingMode === "merchant" && sharedProfileId
        ? { openmeterMerchantBillingProfileId: sharedProfileId }
        : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(appBillingConfig.clientId, appId));
}

/** Commit the app settings, plane and tax change under the authorized owner. */
export async function saveBillingChoice(
  target: { id: string; ownerId: string },
  { supplierTaxId, stripeLivemode, ...settings }: BillingPatchFields,
  merchant: StripeAccountRef | null,
) {
  const { id: appId, ownerId } = target;
  const enablingMerchant = settings.billingMode === "merchant";
  // App-only settings don't need the owner's other apps locked while OpenMeter
  // answers. A failed progressive billing change rolls back the overage form too.
  if (
    !enablingMerchant &&
    supplierTaxId === undefined &&
    stripeLivemode === undefined
  ) {
    return db.transaction(async (tx) => {
      const { billing } = await loadAppForUpdate(tx, appId, ownerId);
      await saveSettings(tx, appId, settings);
      if (
        settings.progressiveBilling !== undefined &&
        settings.progressiveBilling !== billing.progressiveBilling
      ) {
        const { syncProgressiveBillingToOpenMeterProfile } =
          await import("@/lib/openmeter/billing-profiles");
        await syncProgressiveBillingToOpenMeterProfile(
          billing,
          settings.progressiveBilling,
        );
      }
      return { changedMerchant: null, planeChanged: false };
    });
  }

  return changeApp(target, async (tx, app, unusable) => {
    let changedMerchant: ProfileUpdate | null = null;
    if (enablingMerchant || supplierTaxId !== undefined) {
      // A different account can be just as ready, even on the other plane.
      const active = app.billing.stripeLivemode;
      const plane = enablingMerchant
        ? active
        : (stripeLivemode ?? merchant?.livemode ?? active);
      const profile = await getAppProfile(appId, plane, tx);
      if (
        !profile ||
        !merchant ||
        profile.livemode !== merchant.livemode ||
        profile.stripeConnectedAccountId !== merchant.accountId ||
        (plane === active && unusable.has(appId)) ||
        (enablingMerchant && !canSell(profile, supplierTaxId))
      ) {
        throw new MerchantConflictError(
          "The app's Stripe account changed meanwhile. Try again.",
        );
      }
      if (supplierTaxId !== undefined) {
        changedMerchant = await updateProfile(
          tx,
          unusable,
          ownProfile(ownerId, merchant),
          {
            supplierTaxId: supplierTaxId?.trim() || null,
          },
        );
        if (!changedMerchant) {
          throw new MerchantConflictError(
            "This Stripe account moved to another developer account meanwhile",
          );
        }
      }
    }
    const planeChanged =
      stripeLivemode !== undefined &&
      stripeLivemode !== app.billing.stripeLivemode;
    if (planeChanged) {
      await setActivePlane(tx, app, stripeLivemode, unusable);
    }
    await saveSettings(tx, appId, settings);
    return { changedMerchant, planeChanged };
  });
}
