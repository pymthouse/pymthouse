/**
 * Move an app between its live and sandbox connected accounts.
 */
import { eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import { appBillingConfig } from "@/db/schema";
import {
  platformDefaultApplicationFeeBps,
  platformDefaultEndUserCap,
} from "@/lib/billing/platform-billing-defaults";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import {
  appStripeLivemode,
  getMerchantConnectPlane,
  getAppMerchantAccount,
  isMerchantAccountReady,
} from "./account";
import {
  coerceOnboardingMethod,
  parkConnectedAccountPlane,
  syncConnectedAccountFlags,
} from "./account-flags";

export type MerchantConnectPlaneSwitch = {
  changed: boolean;
  livemode: boolean;
  /** Account restored for the target plane, or null when it needs onboarding. */
  accountId: string | null;
  /** True when the target plane can already charge end users. */
  ready: boolean;
};

/** Stripe-derived supplier identity, cleared when leaving a plane. */
const CONNECT_SUPPLIER_RESET = {
  supplierCountry: null,
  supplierName: null,
  supplierBusinessType: null,
  supplierAddressLine1: null,
  supplierAddressLine2: null,
  supplierAddressCity: null,
  supplierAddressState: null,
  supplierAddressPostalCode: null,
  supplierTaxIdOnFileAtStripe: false,
  supplierSyncedAt: null,
} as const;

/**
 * Move the app between the sandbox and live Stripe planes.
 *
 * The plane being left is parked first, so its Connected Account survives; the
 * target plane's parked row (if any) is restored into `app_billing_config`,
 * which is what every consumer reads. Developer-supplied `supplierTaxId` is
 * kept — the rest of the supplier identity is re-derived from the target
 * account by the flag sync below.
 *
 * Park + restore run in one transaction with a row lock on `app_billing_config`
 * so overlapping switches serialize. Stripe flag refresh stays outside the
 * transaction (network I/O must not hold the lock).
 *
 * Callers own the caveat that `billingMode: "merchant"` on a plane that has not
 * finished onboarding cannot sell paid plans until it does.
 */
export async function switchMerchantConnectPlane(input: {
  clientId: string;
  livemode: boolean;
}): Promise<MerchantConnectPlaneSwitch> {
  const { clientId, livemode } = input;

  type SwitchDbResult =
    | {
        changed: false;
        livemode: boolean;
        accountId: string | null;
        ready: boolean;
      }
    | {
        changed: true;
        livemode: boolean;
        accountId: string | null;
      };

  const dbResult: SwitchDbResult = await db.transaction(async (tx) => {
    // Serialize overlapping plane switches for this app.
    const locked = await tx
      .select()
      .from(appBillingConfig)
      .where(eq(appBillingConfig.clientId, clientId))
      .for("update")
      .limit(1);
    const config = locked[0] ?? null;
    const activeAccountId = config?.stripeConnectedAccountId?.trim() || "";

    if (config && appStripeLivemode(config) === livemode) {
      return {
        changed: false as const,
        livemode,
        accountId: activeAccountId || null,
        ready: Boolean(
          activeAccountId &&
            config.stripeChargesEnabled &&
            config.stripeDetailsSubmitted,
        ),
      };
    }

    if (activeAccountId && config) {
      await parkConnectedAccountPlane(
        {
          clientId,
          livemode: appStripeLivemode(config),
          accountId: activeAccountId,
          onboardingMethod: coerceOnboardingMethod(config.stripeOnboardingMethod),
          chargesEnabled: config.stripeChargesEnabled ?? false,
          payoutsEnabled: config.stripePayoutsEnabled ?? false,
          detailsSubmitted: config.stripeDetailsSubmitted ?? false,
          connectedAt: config.connectedAt ?? null,
        },
        tx,
      );
    }

    const target = await getMerchantConnectPlane(clientId, livemode, tx);
    const now = new Date().toISOString();
    const restored = {
      stripeLivemode: livemode,
      stripeConnectedAccountId: target?.stripeConnectedAccountId ?? null,
      stripeOnboardingMethod: target?.stripeOnboardingMethod ?? null,
      stripeChargesEnabled: target?.stripeChargesEnabled ?? false,
      stripePayoutsEnabled: target?.stripePayoutsEnabled ?? false,
      stripeDetailsSubmitted: target?.stripeDetailsSubmitted ?? false,
      connectedAt: target?.connectedAt ?? null,
      ...CONNECT_SUPPLIER_RESET,
      updatedAt: now,
    };

    if (config) {
      await tx
        .update(appBillingConfig)
        .set(restored)
        .where(eq(appBillingConfig.clientId, clientId));
    } else {
      await tx.insert(appBillingConfig).values({
        id: uuidv4(),
        clientId,
        stripeConnectStatus: "disconnected",
        defaultCurrency: "USD",
        endUserCap: platformDefaultEndUserCap(),
        applicationFeeBps: platformDefaultApplicationFeeBps(),
        createdAt: now,
        ...restored,
      });
    }

    const targetAccountId = target?.stripeConnectedAccountId?.trim() || "";
    return {
      changed: true as const,
      livemode,
      accountId: targetAccountId || null,
    };
  });

  if (!dbResult.changed) {
    return dbResult;
  }

  const targetAccountId = dbResult.accountId;
  if (!targetAccountId) {
    return { changed: true, livemode, accountId: null, ready: false };
  }

  // Flags parked on the way out can be stale; re-read Stripe (and re-derive
  // supplier) so the restored plane reports what it can actually do now.
  try {
    await syncConnectedAccountFlags(clientId, targetAccountId, livemode);
  } catch (err) {
    console.warn(
      "Connect flag refresh after plane switch failed",
      sanitizeForLog(clientId),
      sanitizeForLog(err),
    );
  }
  const refreshed = await getAppMerchantAccount(clientId);
  return {
    changed: true,
    livemode,
    accountId: targetAccountId,
    ready: isMerchantAccountReady(refreshed),
  };
}
