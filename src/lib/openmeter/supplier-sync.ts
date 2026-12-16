/**
 * Sync Stripe Connect merchant identity onto the merchant profile and the
 * OpenMeter / Konnect billing profile supplier.
 *
 * Invoices clone the profile at creation and are immutable — keep the supplier
 * correct before the first merchant invoice, and re-sync on account.updated.
 */
import { getHostedAdminClient } from "./admin-client";
import { getAppMerchantAccount } from "@/lib/merchant-profiles/account";
import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import {
  saveStripeSupplier,
  saveSupplierTaxId,
} from "@/lib/merchant-profiles/profile-updates";
import type { StripeAccountRef } from "@/lib/merchant-profiles/profiles";
import {
  getAppBillingConfig,
  persistMerchantBillingProfileIdIfMissing,
  upsertAppBillingConfig,
} from "./billing-profiles";
import {
  type BillingProfileSupplierInput,
  type SupplierGap,
  buildOpenMeterSupplierAddress,
  requiresSupplierTaxId,
  supplierGaps,
  supplierIsComplete,
} from "./billing-supplier";
import { getHostedOpenMeterUrl } from "./constants";
import {
  updateKonnectBillingProfileSupplier,
} from "./konnect-billing-profiles";
import { shouldUseKonnectRoutes } from "./route-mode";
import {
  type ConnectedAccountIdentity,
  fetchConnectedAccountIdentity,
} from "@/lib/stripe/connect-accounts";

export function supplierFromBillingConfig(config: {
  supplierCountry?: string | null;
  supplierAddressLine1?: string | null;
  supplierAddressLine2?: string | null;
  supplierAddressCity?: string | null;
  supplierAddressState?: string | null;
  supplierAddressPostalCode?: string | null;
  supplierTaxId?: string | null;
}): BillingProfileSupplierInput {
  return {
    country: config.supplierCountry,
    addressLine1: config.supplierAddressLine1,
    addressLine2: config.supplierAddressLine2,
    addressCity: config.supplierAddressCity,
    addressState: config.supplierAddressState,
    addressPostalCode: config.supplierAddressPostalCode,
    taxId: config.supplierTaxId,
  };
}

export function supplierDisplayName(config: {
  clientId: string;
  supplierName?: string | null;
}): string {
  const name = config.supplierName?.trim();
  return name || `Tenant ${config.clientId}`;
}

export async function appSupplierGaps(
  clientId: string,
): Promise<SupplierGap[]> {
  const config = await getAppBillingConfig(clientId);
  if (!config) {
    return ["country", "name"];
  }
  return supplierGaps({
    country: config.supplierCountry,
    name: config.supplierName,
    taxId: config.supplierTaxId,
    taxIdOnFileAtStripe: config.supplierTaxIdOnFileAtStripe,
  });
}

export async function syncSupplierToOpenMeterProfile(input: {
  profileId: string;
  name: string;
  supplier?: BillingProfileSupplierInput;
}): Promise<void> {
  const useKonnect = shouldUseKonnectRoutes(
    getHostedOpenMeterUrl(),
    process.env.OPENMETER_API_KEY,
  );
  if (useKonnect) {
    await updateKonnectBillingProfileSupplier({
      profileId: input.profileId,
      name: input.name,
      supplier: input.supplier,
    });
    return;
  }

  const client = getHostedAdminClient();
  const profile = await client.billing.profiles.get(input.profileId);
  if (!profile?.id) {
    throw new Error("OpenMeter billing profile not found");
  }

  const taxId = input.supplier?.taxId?.trim();
  await client.billing.profiles.update(input.profileId, {
    name: profile.name,
    default: profile.default ?? false,
    supplier: {
      name: input.name,
      addresses: [buildOpenMeterSupplierAddress(input.supplier)],
      ...(taxId ? { taxId: { code: taxId } } : {}),
    },
    workflow: profile.workflow,
    apps: profile.apps,
  } as Parameters<typeof client.billing.profiles.update>[1]);
}

/** The OpenMeter billing profile that sells for this app, if it has one. */
async function openMeterSellerProfileId(
  config: NonNullable<Awaited<ReturnType<typeof getAppBillingConfig>>>,
): Promise<string | null> {
  const merchantProfileId = config.openmeterMerchantBillingProfileId?.trim();
  if (merchantProfileId) {
    return merchantProfileId;
  }
  const shared = process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID?.trim();
  if (config.billingMode === "merchant" && shared) {
    await persistMerchantBillingProfileIdIfMissing(config.clientId, null, shared);
    return shared;
  }
  return config.openmeterBillingProfileId?.trim() || null;
}

/**
 * Push the stored supplier of each app to its OpenMeter billing profile. Apps
 * whose active plane is not `livemode` sell as another merchant now.
 */
async function pushSupplier(appIds: string[], livemode: boolean): Promise<void> {
  const pushed = new Set<string>();
  const failures: unknown[] = [];
  for (const appId of appIds) {
    try {
      const config = await getAppBillingConfig(appId);
      if (config?.stripeLivemode !== livemode) {
        continue;
      }
      const profileId = await openMeterSellerProfileId(config);
      if (!profileId || pushed.has(profileId)) {
        continue;
      }
      pushed.add(profileId);
      await syncSupplierToOpenMeterProfile({
        profileId,
        name: supplierDisplayName(config),
        supplier: supplierFromBillingConfig(config),
      });
    } catch (err) {
      // One app's billing profile must not keep the others out of date.
      failures.push(err);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

/**
 * Push the supplier stored for the app's active merchant, without asking
 * Stripe. Does nothing until Stripe has told us who that merchant is.
 */
export async function pushStoredSupplier(appId: string): Promise<void> {
  const config = await getAppBillingConfig(appId);
  if (config?.supplierCountry) {
    await pushSupplier([appId], config.stripeLivemode);
  }
}

export type SyncSupplierStatus = "synced" | "onboarding_incomplete" | "no_account";

/**
 * Read the account's seller details from Stripe, store them on the owner's
 * merchant profile and push them to the billing profile of every app that uses
 * it. Never overwrites the tax id the developer typed.
 */
export async function syncSupplierFromStripe(
  ownerId: string,
  account: StripeAccountRef,
): Promise<SyncSupplierStatus> {
  const identity = await fetchConnectedAccountIdentity(
    account.accountId,
    account.livemode,
  );
  // Onboarding has not produced a country yet.
  if (!identity.detailsSubmitted && !identity.country) {
    return "onboarding_incomplete";
  }
  const saved = await saveStripeSupplier(ownerId, account, {
    supplierCountry: identity.country,
    supplierName: identity.legalName,
    supplierBusinessType: identity.businessType,
    supplierAddressLine1: identity.addressLine1,
    supplierAddressLine2: identity.addressLine2,
    supplierAddressCity: identity.addressCity,
    supplierAddressState: identity.addressState,
    supplierAddressPostalCode: identity.addressPostalCode,
    supplierTaxIdOnFileAtStripe: identity.taxIdProvided,
  });
  if (!saved) {
    return "no_account";
  }
  await pushSupplier(saved.appIds, account.livemode);
  return "synced";
}

/**
 * Store the tax id the developer typed on the app's merchant profile, so every
 * app selling as that merchant gets it. With no account yet, the app keeps it
 * for the account it connects.
 */
export async function setAppSupplierTaxId(input: {
  clientId: string;
  taxId: string | null;
}): Promise<void> {
  const taxId = input.taxId?.trim() || null;
  const account = await getAppMerchantAccount(input.clientId);
  if (!account) {
    await upsertAppBillingConfig(input.clientId, { supplierTaxId: taxId });
    return;
  }
  const ownerId = await getAppOwnerId(input.clientId);
  const saved = await saveSupplierTaxId(ownerId, account, taxId);
  if (!saved) {
    throw new Error("This Stripe account belongs to another developer account");
  }
  await pushSupplier(saved.appIds, account.livemode);
}

/** Prefer direct when supplier is complete; otherwise destination (platform MoR). */
export function resolveMerchantChargeModel(config: {
  supplierCountry?: string | null;
  supplierName?: string | null;
  supplierTaxId?: string | null;
  supplierTaxIdOnFileAtStripe?: boolean | null;
}): "direct" | "destination" {
  if (
    supplierIsComplete({
      country: config.supplierCountry,
      name: config.supplierName,
      taxId: config.supplierTaxId,
      taxIdOnFileAtStripe: config.supplierTaxIdOnFileAtStripe,
    })
  ) {
    return "direct";
  }
  return "destination";
}

/**
 * Charge model for settlement metadata.
 * Omit `accountIdentity` for the active plane (supplier columns on
 * `app_billing_config`). Pass the parked Connected Account's identity when
 * those columns describe the other plane — they are not parked — with that
 * account's own `supplierTaxId` in `config`. `null` means that identity is
 * unknown, so the model is destination rather than the active plane's supplier.
 */
export function chargeModelForConnectPlane(input: {
  config: {
    supplierCountry?: string | null;
    supplierName?: string | null;
    supplierTaxId?: string | null;
    supplierTaxIdOnFileAtStripe?: boolean | null;
  };
  accountIdentity?: Pick<
    ConnectedAccountIdentity,
    "country" | "legalName" | "taxIdProvided" | "detailsSubmitted"
  > | null;
}): "direct" | "destination" {
  if (input.accountIdentity === undefined) {
    return resolveMerchantChargeModel(input.config);
  }
  if (
    !input.accountIdentity ||
    (!input.accountIdentity.detailsSubmitted && !input.accountIdentity.country)
  ) {
    return "destination";
  }
  return resolveMerchantChargeModel({
    supplierCountry: input.accountIdentity.country,
    supplierName: input.accountIdentity.legalName,
    supplierTaxId: input.config.supplierTaxId,
    supplierTaxIdOnFileAtStripe: input.accountIdentity.taxIdProvided,
  });
}

export function supplierStatusPayload(config: {
  supplierCountry?: string | null;
  supplierName?: string | null;
  supplierTaxId?: string | null;
  supplierTaxIdOnFileAtStripe?: boolean | null;
  supplierSyncedAt?: string | null;
  supplierBusinessType?: string | null;
}) {
  const gaps = supplierGaps({
    country: config.supplierCountry,
    name: config.supplierName,
    taxId: config.supplierTaxId,
    taxIdOnFileAtStripe: config.supplierTaxIdOnFileAtStripe,
  });
  return {
    supplierCountry: config.supplierCountry ?? null,
    supplierName: config.supplierName ?? null,
    supplierBusinessType: config.supplierBusinessType ?? null,
    supplierTaxId: config.supplierTaxId ?? null,
    supplierTaxIdOnFileAtStripe: Boolean(config.supplierTaxIdOnFileAtStripe),
    supplierTaxIdRequired: requiresSupplierTaxId(config.supplierCountry),
    supplierSyncedAt: config.supplierSyncedAt ?? null,
    supplierGaps: gaps,
    supplierComplete: gaps.length === 0,
  };
}
