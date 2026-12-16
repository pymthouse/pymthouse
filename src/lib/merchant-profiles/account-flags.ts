/**
 * Connected-account capability flags: refresh them from Stripe and store them for an app's plane.
 */
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import { appBillingConfig, appStripeConnectAccounts } from "@/db/schema";
import {
  platformDefaultApplicationFeeBps,
  platformDefaultEndUserCap,
} from "@/lib/billing/platform-billing-defaults";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import {
  refreshConnectedAccountStatus,
  type StripeOnboardingMethod,
} from "@/lib/stripe/connect-accounts";
import {
  type ConnectDb,
  appStripeLivemode,
  getAppMerchantAccount,
  getMerchantConnectPlane,
} from "./account";

export function coerceOnboardingMethod(
  value: string | null | undefined,
): StripeOnboardingMethod | null {
  if (value === "account_link" || value === "oauth") {
    return value;
  }
  return null;
}

/**
 * Mirror the active plane's Connect state into its parked row, so switching
 * away and back does not require re-onboarding.
 */
export async function parkConnectedAccountPlane(
  input: {
    clientId: string;
    livemode: boolean;
    accountId: string;
    onboardingMethod?: StripeOnboardingMethod | null;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    detailsSubmitted: boolean;
    connectedAt: string | null;
  },
  exec: ConnectDb = db,
): Promise<void> {
  const existing = await getMerchantConnectPlane(
    input.clientId,
    input.livemode,
    exec,
  );
  const now = new Date().toISOString();
  const values = {
    stripeConnectedAccountId: input.accountId,
    stripeChargesEnabled: input.chargesEnabled,
    stripePayoutsEnabled: input.payoutsEnabled,
    stripeDetailsSubmitted: input.detailsSubmitted,
    connectedAt: input.connectedAt,
    // Keep a previously recorded method when the caller has nothing better.
    stripeOnboardingMethod:
      input.onboardingMethod ??
      coerceOnboardingMethod(existing?.stripeOnboardingMethod) ??
      null,
    updatedAt: now,
  };
  if (existing) {
    await exec
      .update(appStripeConnectAccounts)
      .set(values)
      .where(eq(appStripeConnectAccounts.id, existing.id));
    return;
  }
  await exec.insert(appStripeConnectAccounts).values({
    id: uuidv4(),
    clientId: input.clientId,
    livemode: input.livemode,
    createdAt: now,
    ...values,
  });
}

/**
 * Drop the connected account on the app's active plane (disconnect). The other
 * plane is untouched. Nothing is deleted at Stripe.
 */
export async function disconnectActiveMerchantAccount(
  clientId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Same row lock as a plane switch, so the account dropped is the active one.
    const locked = await tx
      .select({ stripeLivemode: appBillingConfig.stripeLivemode })
      .from(appBillingConfig)
      .where(eq(appBillingConfig.clientId, clientId))
      .for("update")
      .limit(1);
    await tx
      .update(appBillingConfig)
      .set({
        stripeConnectedAccountId: null,
        stripeOnboardingMethod: null,
        stripeChargesEnabled: false,
        stripePayoutsEnabled: false,
        stripeDetailsSubmitted: false,
        connectedAt: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(appBillingConfig.clientId, clientId));
    await tx
      .delete(appStripeConnectAccounts)
      .where(
        and(
          eq(appStripeConnectAccounts.clientId, clientId),
          eq(
            appStripeConnectAccounts.livemode,
            appStripeLivemode(locked[0]),
          ),
        ),
      );
  });
}

/**
 * Whether a Connect flag refresh may mutate the active `app_billing_config` row.
 *
 * After a Live↔Sandbox plane switch, `syncConnectedAccountFlags` / webhooks can
 * still finish Stripe I/O for the plane that was just parked. Writing that
 * `acct_` onto active without flipping `stripeLivemode` leaves a corrupted
 * active plane (sandbox livemode + live account, or the reverse).
 */
export function shouldWriteActiveConnectFlags(input: {
  existing:
    | {
        stripeConnectedAccountId?: string | null;
        stripeLivemode?: boolean | null;
      }
    | null
    | undefined;
  accountId: string;
  livemode: boolean;
}): boolean {
  if (!input.existing) {
    // No active row yet — allow create/seed during first onboarding.
    return true;
  }
  const activeAccountId = input.existing.stripeConnectedAccountId?.trim() || "";
  return (
    activeAccountId === input.accountId &&
    appStripeLivemode(input.existing) === input.livemode
  );
}

async function persistConnectedAccountFlags(input: {
  clientId: string;
  accountId: string;
  livemode: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}): Promise<void> {
  const ready = input.chargesEnabled && input.detailsSubmitted;

  // Serialize against switchMerchantConnectPlane's row lock so we re-check the
  // active plane after Stripe I/O, not on a stale pre-switch snapshot.
  await db.transaction(async (tx) => {
    const locked = await tx
      .select()
      .from(appBillingConfig)
      .where(eq(appBillingConfig.clientId, input.clientId))
      .for("update")
      .limit(1);
    const existing = locked[0] ?? null;
    const writeActive = shouldWriteActiveConnectFlags({
      existing,
      accountId: input.accountId,
      livemode: input.livemode,
    });
    const parkedBefore = writeActive
      ? null
      : await getMerchantConnectPlane(input.clientId, input.livemode, tx);
    // The app disconnected this account while Stripe was answering: a plane
    // switch always parks the account first, so it would still be stored here.
    if (
      !writeActive &&
      parkedBefore?.stripeConnectedAccountId.trim() !== input.accountId
    ) {
      return;
    }
    const merchantProfileId =
      existing?.openmeterMerchantBillingProfileId?.trim() ||
      process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID?.trim() ||
      null;
    const connectedAtSource = writeActive ? existing : parkedBefore;
    const connectedAt = ready
      ? (connectedAtSource?.connectedAt ?? new Date().toISOString())
      : (connectedAtSource?.connectedAt ?? null);
    const onboardingMethod = coerceOnboardingMethod(
      writeActive
        ? existing?.stripeOnboardingMethod
        : (parkedBefore?.stripeOnboardingMethod ??
            existing?.stripeOnboardingMethod),
    );

    // Always refresh the parked row for this plane so switching back still
    // sees up-to-date charges/details flags — even when we must not touch active.
    await parkConnectedAccountPlane(
      {
        clientId: input.clientId,
        livemode: input.livemode,
        accountId: input.accountId,
        onboardingMethod,
        chargesEnabled: input.chargesEnabled,
        payoutsEnabled: input.payoutsEnabled,
        detailsSubmitted: input.detailsSubmitted,
        connectedAt,
      },
      tx,
    );

    if (!writeActive) {
      return;
    }

    // Do not write stripeConnectStatus here — that column is Plane A (OM Stripe
    // app install). Merchant readiness is stripeChargesEnabled + detailsSubmitted.
    const now = new Date().toISOString();
    const values = {
      stripeConnectedAccountId: input.accountId,
      stripeChargesEnabled: input.chargesEnabled,
      stripePayoutsEnabled: input.payoutsEnabled,
      stripeDetailsSubmitted: input.detailsSubmitted,
      connectedAt,
      ...(existing?.billingMode === "merchant" && merchantProfileId
        ? { openmeterMerchantBillingProfileId: merchantProfileId }
        : {}),
      updatedAt: now,
    };
    if (existing) {
      await tx
        .update(appBillingConfig)
        .set(values)
        .where(eq(appBillingConfig.clientId, input.clientId));
      return;
    }
    await tx.insert(appBillingConfig).values({
      id: uuidv4(),
      clientId: input.clientId,
      stripeConnectStatus: "disconnected",
      defaultCurrency: "USD",
      endUserCap: platformDefaultEndUserCap(),
      applicationFeeBps: platformDefaultApplicationFeeBps(),
      createdAt: now,
      ...values,
    });
  });
}

/**
 * Test-only entry to exercise Connect flag persistence after a plane switch.
 * Always throws outside NODE_ENV=test.
 */
export async function __persistConnectedAccountFlagsForTests(input: {
  clientId: string;
  accountId: string;
  livemode: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}): Promise<void> {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__persistConnectedAccountFlagsForTests is only available in test",
    );
  }
  await persistConnectedAccountFlags(input);
}

export async function syncConnectedAccountFlags(
  clientId: string,
  accountId: string,
  livemode = true,
): Promise<{
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}> {
  const status = await refreshConnectedAccountStatus(accountId, livemode);
  await persistConnectedAccountFlags({
    clientId,
    accountId,
    livemode,
    chargesEnabled: status.chargesEnabled,
    payoutsEnabled: status.payoutsEnabled,
    detailsSubmitted: status.detailsSubmitted,
  });
  // Keep invoice supplier columns in sync whenever we refresh Connect flags
  // (return URL, Account Link refresh, GET status). Webhook path uses the
  // same helper — without this, merchant mode sees empty country/name.
  await syncSupplierBestEffort(clientId, accountId, livemode);
  return {
    chargesEnabled: status.chargesEnabled,
    payoutsEnabled: status.payoutsEnabled,
    detailsSubmitted: status.detailsSubmitted,
  };
}

async function syncSupplierBestEffort(
  clientId: string,
  accountId: string,
  livemode = true,
): Promise<void> {
  try {
    const { syncTenantSupplierFromConnect } = await import(
      "@/lib/openmeter/supplier-sync"
    );
    await syncTenantSupplierFromConnect({
      clientId,
      accountId,
      livemode,
    });
  } catch (err) {
    console.warn(
      "supplier sync after Connect flag refresh failed",
      sanitizeForLog(clientId),
      sanitizeForLog(err),
    );
  }
}

/**
 * Apply Connect capability flags from a verified `account.updated` webhook.
 * No-ops when the acct_ is not the app's active account, or when the app's
 * stripeLivemode does not match the webhook plane (`ignored: livemode_mismatch`).
 *
 * Updates for a parked (non-active) plane are therefore dropped; switching back
 * to that plane re-reads the account from Stripe, so nothing is lost.
 */
export async function applyConnectedAccountWebhookUpdate(input: {
  accountId: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  /** Webhook plane: live ingress must not mutate sandbox apps, and vice versa. */
  expectedLivemode: boolean;
}): Promise<{ updated: boolean; clientId?: string; ignored?: string }> {
  const rows = await db
    .select({ clientId: appBillingConfig.clientId })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.stripeConnectedAccountId, input.accountId))
    .limit(1);
  const clientId = rows[0]?.clientId;
  if (!clientId) {
    return { updated: false };
  }
  const account = await getAppMerchantAccount(clientId);
  if (account?.livemode !== input.expectedLivemode) {
    return { updated: false, clientId, ignored: "livemode_mismatch" };
  }
  await persistConnectedAccountFlags({
    clientId,
    accountId: input.accountId,
    livemode: input.expectedLivemode,
    chargesEnabled: input.chargesEnabled,
    payoutsEnabled: input.payoutsEnabled,
    detailsSubmitted: input.detailsSubmitted,
  });
  await syncSupplierBestEffort(
    clientId,
    input.accountId,
    input.expectedLivemode,
  );
  return { updated: true, clientId };
}

export async function syncMerchantConnectStatus(clientId: string): Promise<void> {
  const account = await getAppMerchantAccount(clientId);
  if (!account) {
    return;
  }
  await syncConnectedAccountFlags(clientId, account.accountId, account.livemode);
}
