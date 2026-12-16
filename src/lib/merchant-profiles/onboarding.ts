/**
 * Merchant onboarding via Stripe Account Links.
 * OpenMeter Stripe app wiring remains a side effect for Starter until cutover.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/db/index";
import { appBillingOauthStates } from "@/db/schema";
import {
  getAppBillingConfig,
  upsertAppBillingConfig,
  ensureAppStripeBillingReady,
} from "@/lib/openmeter/billing-profiles";
import {
  connectAccountLinkUrls,
  createAccountOnboardingLink,
  createMerchantConnectedAccount,
  exchangeConnectOAuthCode,
  type StripeOnboardingMethod,
} from "@/lib/stripe/connect-accounts";
import {
  appStripeLivemode,
  getAppMerchantAccount,
  getMerchantConnectPlane,
} from "./account";
import { syncConnectedAccountFlags } from "./account-flags";

export type MerchantConnectMode = "account_link";

/**
 * Livemode for a new Merchant Connect onboarding (no acct_ yet).
 * Linked accounts and merchant-mode apps keep stored stripeLivemode (live
 * unless explicitly sandbox). First Connect from owner_rollup defaults to
 * sandbox unless the operator already PATCHed stripeLivemode true.
 */
export function merchantConnectOnboardingLivemode(
  config: {
    stripeLivemode?: boolean | null;
    billingMode?: string | null;
    stripeConnectedAccountId?: string | null;
  } | null | undefined,
): boolean {
  if (config?.stripeConnectedAccountId?.trim()) {
    return appStripeLivemode(config);
  }
  if (config?.billingMode === "merchant") {
    return appStripeLivemode(config);
  }
  return config?.stripeLivemode === true;
}

/**
 * Live vs sandbox for `startMerchantConnect`.
 * An explicit Payments-toggle value wins until a Connected Account is linked.
 */
export function resolveStartMerchantConnectLivemode(input: {
  requestedLivemode?: boolean;
  config: {
    stripeLivemode?: boolean | null;
    billingMode?: string | null;
    stripeConnectedAccountId?: string | null;
  } | null | undefined;
}): boolean {
  const linked = Boolean(input.config?.stripeConnectedAccountId?.trim());
  if (typeof input.requestedLivemode === "boolean" && !linked) {
    return input.requestedLivemode;
  }
  return merchantConnectOnboardingLivemode(input.config);
}

/** Ensure OM Starter billing profile still exists (platform path). */
async function ensureOmStarterSideEffect(clientId: string): Promise<void> {
  try {
    await ensureAppStripeBillingReady({ clientId });
  } catch {
    // Non-fatal: merchant Connect can proceed without OM Stripe profile.
  }
}

export async function startMerchantConnect({
  clientId,
  email,
  displayName,
  stripeLivemode: requestedLivemode,
}: {
  clientId: string;
  /** Reserved for audit / future session binding; Account Links do not persist OAuth state. */
  userId: string;
  mode?: MerchantConnectMode;
  email?: string;
  displayName?: string;
  /** Selected Live/Sandbox mode from Payments. Ignored once an acct_ is linked. */
  stripeLivemode?: boolean;
}): Promise<{ method: "account_link"; url: string; accountId: string }> {
  await ensureOmStarterSideEffect(clientId);

  let existing = await getAppBillingConfig(clientId);
  const linkedAccountId = existing?.stripeConnectedAccountId?.trim() || "";
  // Persist the Payments toggle on this request. Complete-onboarding used to
  // ignore the selected mode and fall through to the owner_rollup sandbox default.
  if (typeof requestedLivemode === "boolean" && !linkedAccountId) {
    await upsertAppBillingConfig(clientId, { stripeLivemode: requestedLivemode });
    existing = await getAppBillingConfig(clientId);
  }
  const livemode = resolveStartMerchantConnectLivemode({
    requestedLivemode,
    config: existing,
  });
  // Resume this plane's own onboarding. After a plane switch the active config
  // has no account, but the plane may already have a parked acct_ to finish.
  const parked = await getMerchantConnectPlane(clientId, livemode);
  let accountId =
    linkedAccountId || (parked?.stripeConnectedAccountId?.trim() ?? "");
  if (!accountId) {
    accountId = await createMerchantConnectedAccount({
      clientId,
      email,
      displayName,
      livemode,
    });
  }
  if (accountId !== linkedAccountId) {
    await upsertAppBillingConfig(clientId, {
      stripeConnectedAccountId: accountId,
      stripeOnboardingMethod: "account_link" satisfies StripeOnboardingMethod,
      stripeChargesEnabled: parked?.stripeChargesEnabled ?? false,
      stripePayoutsEnabled: parked?.stripePayoutsEnabled ?? false,
      stripeDetailsSubmitted: parked?.stripeDetailsSubmitted ?? false,
      connectedAt: parked?.connectedAt ?? null,
      stripeLivemode: livemode,
    });
  }

  const urls = connectAccountLinkUrls(clientId);
  const linkUrl = await createAccountOnboardingLink({
    accountId,
    refreshUrl: urls.refreshUrl,
    returnUrl: urls.returnUrl,
    livemode,
  });
  await syncConnectedAccountFlags(clientId, accountId, livemode);
  return { method: "account_link", url: linkUrl, accountId };
}

export async function refreshMerchantAccountLink(clientId: string): Promise<{
  url: string;
  accountId: string;
}> {
  const account = await getAppMerchantAccount(clientId);
  if (!account) {
    throw new Error("No Connected Account yet — start onboarding first");
  }
  if (account.onboardingMethod === "oauth" && account.chargesEnabled) {
    throw new Error("OAuth-linked accounts do not use Account Links");
  }
  const { accountId, livemode } = account;
  const urls = connectAccountLinkUrls(clientId);
  const url = await createAccountOnboardingLink({
    accountId,
    refreshUrl: urls.refreshUrl,
    returnUrl: urls.returnUrl,
    livemode,
  });
  await syncConnectedAccountFlags(clientId, accountId, livemode);
  return { url, accountId };
}

export async function completeMerchantConnectOAuth(input: {
  clientId: string;
  state: string;
  code: string;
}): Promise<void> {
  const rows = await db
    .delete(appBillingOauthStates)
    .where(
      and(
        eq(appBillingOauthStates.state, input.state),
        eq(appBillingOauthStates.clientId, input.clientId),
      ),
    )
    .returning();
  const row = rows[0];
  if (!row) {
    throw new Error("Invalid or expired OAuth state");
  }
  if (row.expiresAt < new Date().toISOString()) {
    throw new Error("OAuth state expired");
  }

  const existing = await getAppBillingConfig(input.clientId);
  const livemode = merchantConnectOnboardingLivemode(existing);
  const accountId = await exchangeConnectOAuthCode(input.code, livemode);
  await upsertAppBillingConfig(input.clientId, {
    stripeConnectedAccountId: accountId,
    stripeOnboardingMethod: "oauth",
    stripeLivemode: livemode,
  });
  await syncConnectedAccountFlags(input.clientId, accountId, livemode);
  await ensureOmStarterSideEffect(input.clientId);
}
