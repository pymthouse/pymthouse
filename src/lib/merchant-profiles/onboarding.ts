/**
 * Merchant onboarding via Stripe Account Links.
 * OpenMeter Stripe app wiring remains a side effect for Starter until cutover.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/db/index";
import { appBillingOauthStates } from "@/db/schema";
import {
  getAppBillingConfig,
  ensureAppStripeBillingReady,
} from "@/lib/openmeter/billing-profiles";
import {
  connectAccountLinkUrls,
  createAccountOnboardingLink,
  createMerchantConnectedAccount,
  exchangeConnectOAuthCode,
} from "@/lib/stripe/connect-accounts";
import { appStripeLivemode, getAppMerchantAccount } from "./account";
import { syncConnectedAccountFlags } from "./account-flags";
import {
  changeApp,
  issueMerchantLink,
  linkAppToAccount,
  setActivePlane,
  type MerchantApp,
} from "./app-link";
import { getAppProfile, type StripeAccountRef } from "./profiles";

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
  app,
  email,
  displayName,
  stripeLivemode: requestedLivemode,
}: {
  app: MerchantApp;
  mode?: MerchantConnectMode;
  email?: string;
  displayName?: string;
  /** Selected Live/Sandbox mode from Payments. Ignored once an acct_ is linked. */
  stripeLivemode?: boolean;
}): Promise<{ method: "account_link"; url: string; accountId: string }> {
  const { id: clientId } = app;
  // Decide which account to resume under the same owner lock as the toggle.
  const { livemode, existing } = await changeApp(
    app,
    async (tx, current, unusable) => {
      const { billing } = current;
      const plane = resolveStartMerchantConnectLivemode({
        requestedLivemode,
        config: unusable.has(clientId)
          ? { ...billing, stripeConnectedAccountId: null }
          : billing,
      });
      if (plane !== billing.stripeLivemode) {
        await setActivePlane(tx, current, plane, unusable);
      }
      const profile = await getAppProfile(clientId, plane, tx);
      return { livemode: plane, existing: profile?.stripeConnectedAccountId };
    },
  );
  let accountId = existing;
  if (!accountId) {
    accountId = await createMerchantConnectedAccount({
      clientId,
      email,
      displayName,
      livemode,
    });
    await linkAppToAccount({
      appId: clientId,
      ownerId: app.ownerId,
      requireEmptyPlane: true,
      accountId,
      livemode,
      onboardingMethod: "account_link",
    });
  }

  await ensureOmStarterSideEffect(clientId);
  const url = await onboardingUrl(app, { accountId, livemode });
  return { method: "account_link", url, accountId };
}

function onboardingUrl(app: MerchantApp, account: StripeAccountRef) {
  return issueMerchantLink(app, account, async () => {
    const url = await createAccountOnboardingLink({
      ...account,
      ...connectAccountLinkUrls(app.id),
    });
    await syncConnectedAccountFlags(app.id, account.accountId, account.livemode);
    return url;
  });
}

export async function refreshMerchantAccountLink(app: MerchantApp): Promise<{
  url: string;
  accountId: string;
}> {
  const account = await getAppMerchantAccount(app.id);
  if (!account) {
    throw new Error("No Connected Account yet — start onboarding first");
  }
  if (account.onboardingMethod === "oauth" && account.chargesEnabled) {
    throw new Error("OAuth-linked accounts do not use Account Links");
  }
  const url = await onboardingUrl(app, account);
  return { url, accountId: account.accountId };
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
  await linkAppToAccount({
    appId: input.clientId,
    ownerId: row.userId,
    accountId,
    livemode,
    onboardingMethod: "oauth",
  });
  await syncConnectedAccountFlags(input.clientId, accountId, livemode);
  await ensureOmStarterSideEffect(input.clientId);
}
