/**
 * Ownership check for prepaid top-up settlement: the `client_id` carried in the
 * Checkout session metadata must belong to the `owner_user_id` in the same
 * metadata, so a forged session cannot credit another owner's wallet.
 *
 * Lives outside the webhook route because a Next.js route module may only
 * export route fields (`POST`, `runtime`, …) — a test seam exported from
 * `route.ts` fails `next build`'s route type check.
 */
import { getAppBillingConfig } from "@/lib/openmeter/billing-profiles";
import { listOwnedPublicClientIds } from "@/lib/openmeter/customers";
import { getProviderApp } from "@/lib/provider-apps";
import type { StripeWebhookSecretKind } from "@/lib/stripe/webhook";

export type TopUpClientOwnedByOwner = (
  clientId: string,
  ownerUserId: string,
) => Promise<boolean>;

export type MerchantTopUpAccountMatches = (
  clientId: string,
  connectedAccountId: string,
) => Promise<boolean>;

export type ResolveAppBillingCurrency = (clientId: string) => Promise<string>;

let topUpClientOwnedByOwnerForTests: TopUpClientOwnedByOwner | null = null;
let merchantTopUpAccountMatchesForTests: MerchantTopUpAccountMatches | null =
  null;
let resolveAppBillingCurrencyForTests: ResolveAppBillingCurrency | null = null;

/**
 * Test-only override for top-up ownership checks (Stripe webhook route).
 * Always `null` (inert) outside NODE_ENV=test.
 */
export function __setTopUpClientOwnedByOwnerForTests(
  fn: TopUpClientOwnedByOwner | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__setTopUpClientOwnedByOwnerForTests is only available in test");
  }
  topUpClientOwnedByOwnerForTests = fn;
}

/**
 * Test-only override for merchant Connect top-up account matching.
 * Always `null` (inert) outside NODE_ENV=test.
 */
export function __setMerchantTopUpAccountMatchesForTests(
  fn: MerchantTopUpAccountMatches | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__setMerchantTopUpAccountMatchesForTests is only available in test",
    );
  }
  merchantTopUpAccountMatchesForTests = fn;
}

/**
 * Test-only override for app billing currency resolution (auto top-up).
 * Always `null` (inert) outside NODE_ENV=test.
 */
export function __setResolveAppBillingCurrencyForTests(
  fn: ResolveAppBillingCurrency | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__setResolveAppBillingCurrencyForTests is only available in test",
    );
  }
  resolveAppBillingCurrencyForTests = fn;
}

/** Stripe / app currency codes compared case-insensitively. */
export function normalizeStripeCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

/**
 * App settlement currency from `app_billing_config.default_currency`
 * (defaults to `usd`). Auto top-up create + webhook settle must agree.
 */
export async function resolveAppBillingCurrency(
  clientId: string,
): Promise<string> {
  if (resolveAppBillingCurrencyForTests) {
    return resolveAppBillingCurrencyForTests(clientId);
  }
  const app = await getProviderApp(clientId.trim());
  if (!app) {
    return "usd";
  }
  const config = await getAppBillingConfig(app.id);
  return normalizeStripeCurrency(config?.defaultCurrency) ?? "usd";
}

export async function topUpClientOwnedByOwner(
  clientId: string,
  ownerUserId: string,
): Promise<boolean> {
  if (topUpClientOwnedByOwnerForTests) {
    return topUpClientOwnedByOwnerForTests(clientId, ownerUserId);
  }
  const owned = await listOwnedPublicClientIds(ownerUserId);
  return owned.includes(clientId);
}

/** Why a platform-signed owner top-up may not credit the owner's wallet. */
export type OwnerTopUpDenial =
  | "connect_account_event"
  | "topup_requires_platform_secret"
  | "owner_incomplete_metadata"
  | "client_not_owned_by_owner";

/**
 * Tenancy decision for an owner-wallet top-up, without the HTTP answer: the
 * event must be platform-signed, carry no Connect `account`, and `client_id`
 * must belong to the owner. Null means allowed. Throws when ownership cannot
 * be read (callers retry). The Stripe plane is the caller's decision.
 */
export async function ownerTopUpTenancyDenial(input: {
  secretKind: StripeWebhookSecretKind;
  account: string | null;
  clientId: string;
  ownerUserId: string;
}): Promise<OwnerTopUpDenial | null> {
  if (input.account) return "connect_account_event";
  if (input.secretKind !== "platform") return "topup_requires_platform_secret";
  const ownerUserId = input.ownerUserId.trim();
  if (!ownerUserId || !input.clientId.trim()) return "owner_incomplete_metadata";
  const owned = await topUpClientOwnedByOwner(input.clientId, ownerUserId);
  return owned ? null : "client_not_owned_by_owner";
}

async function merchantConnectedAccountMatches(
  clientId: string,
  connectedAccountId: string,
  activePlaneOnly: boolean,
): Promise<boolean> {
  if (merchantTopUpAccountMatchesForTests) {
    return merchantTopUpAccountMatchesForTests(clientId, connectedAccountId);
  }
  const accountId = connectedAccountId.trim();
  if (!accountId) {
    return false;
  }
  const app = await getProviderApp(clientId.trim());
  if (!app) {
    return false;
  }
  if (activePlaneOnly) {
    const config = await getAppBillingConfig(app.id);
    return config?.stripeConnectedAccountId?.trim() === accountId;
  }
  const { resolveMerchantConnectAccountPlane } = await import(
    "@/lib/stripe/merchant-connect"
  );
  const plane = await resolveMerchantConnectAccountPlane(app.id, accountId);
  return plane != null;
}

/**
 * Payment-method restore: the event's `account` must be the app's *active*
 * Connected Account. A parked `acct_` must not restore onto the active plane.
 */
export async function merchantActiveConnectedAccountMatches(
  clientId: string,
  connectedAccountId: string,
): Promise<boolean> {
  return merchantConnectedAccountMatches(clientId, connectedAccountId, true);
}

/**
 * Merchant Connect top-up: the event's `account` must match the app's
 * Connected Account — active plane in `app_billing_config`, or a parked plane
 * in `app_stripe_connect_accounts` after a Live↔Sandbox switch.
 */
export async function merchantTopUpAccountMatches(
  clientId: string,
  connectedAccountId: string,
): Promise<boolean> {
  return merchantConnectedAccountMatches(clientId, connectedAccountId, false);
}
