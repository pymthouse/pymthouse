/**
 * The Stripe connected account an app collects on, per Stripe plane, and whether it can take payments.
 */
import { and, eq, ne, or, sql } from "drizzle-orm";
import { db, type Db } from "@/db/index";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";

/** The Stripe connected account an app collects on, for one Stripe plane. */
export type MerchantAccount = {
  accountId: string;
  livemode: boolean;
  /** How the merchant linked: account_link | oauth. */
  onboardingMethod: string | null;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  connectedAt: string | null;
};

/** The columns that describe a connected account, on the active plane or a parked one. */
type MerchantAccountRow = {
  livemode: boolean;
  stripeConnectedAccountId: string | null;
  stripeOnboardingMethod: string | null;
  stripeChargesEnabled: boolean;
  stripePayoutsEnabled: boolean;
  stripeDetailsSubmitted: boolean;
  connectedAt: string | null;
};

function merchantAccountFromRow(
  row: MerchantAccountRow | null,
): MerchantAccount | null {
  const accountId = row?.stripeConnectedAccountId?.trim();
  if (!row || !accountId) {
    return null;
  }
  return {
    accountId,
    livemode: row.livemode,
    onboardingMethod: row.stripeOnboardingMethod,
    chargesEnabled: row.stripeChargesEnabled,
    payoutsEnabled: row.stripePayoutsEnabled,
    detailsSubmitted: row.stripeDetailsSubmitted,
    connectedAt: row.connectedAt,
  };
}

/**
 * The row's account, or null when its profile is another owner's or for the other
 * plane: older code can give an app to a new owner and leave the previous owner's
 * account on it.
 */
async function ownAccount(
  appId: string,
  row: MerchantAccountRow | null,
): Promise<MerchantAccount | null> {
  const account = merchantAccountFromRow(row);
  if (!account) {
    return null;
  }
  const [unusable] = await db
    .select({ id: merchantProfiles.id })
    .from(merchantProfiles)
    .innerJoin(developerApps, eq(developerApps.id, appId))
    .where(
      and(
        eq(merchantProfiles.stripeConnectedAccountId, account.accountId),
        or(
          ne(merchantProfiles.ownerUserId, developerApps.ownerId),
          ne(merchantProfiles.livemode, account.livemode),
        ),
      ),
    )
    .limit(1);
  return unusable ? null : account;
}

async function readActivePlane(
  appId: string,
): Promise<MerchantAccountRow | null> {
  const rows = await db
    .select({
      livemode: appBillingConfig.stripeLivemode,
      stripeConnectedAccountId: appBillingConfig.stripeConnectedAccountId,
      stripeOnboardingMethod: appBillingConfig.stripeOnboardingMethod,
      stripeChargesEnabled: appBillingConfig.stripeChargesEnabled,
      stripePayoutsEnabled: appBillingConfig.stripePayoutsEnabled,
      stripeDetailsSubmitted: appBillingConfig.stripeDetailsSubmitted,
      connectedAt: appBillingConfig.connectedAt,
    })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, appId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * The connected account `appId` (`developer_apps.id`) collects on, or null when
 * the plane has none of its owner's. Omit `livemode` for the app's active plane.
 *
 * Reads the columns merchant profiles are copied to (see `legacy-columns.ts`),
 * which are right whichever version of this code wrote last.
 *
 * Read the account through this function, and take the plane from the result's
 * `livemode`, so the two always come from the same row. Only
 * `src/lib/merchant-profiles/` should touch the columns behind it.
 */
export async function getAppMerchantAccount(
  appId: string,
  livemode?: boolean,
): Promise<MerchantAccount | null> {
  const active = await readActivePlane(appId);
  if (livemode === undefined || active?.livemode === livemode) {
    return ownAccount(appId, active);
  }
  return getParkedMerchantAccount(appId, livemode);
}

/**
 * The app's active plane and the account it collects on, as one read. The
 * account is null when the plane has none of its owner's, but the plane is
 * still reported, so callers comparing planes do not mistake "no eligible
 * account" for "the plane moved".
 */
export async function getAppMerchantAccountWithPlane(
  appId: string,
): Promise<{
  livemode: boolean;
  account: MerchantAccount | null;
} | null> {
  const active = await readActivePlane(appId);
  if (!active) {
    return null;
  }
  return {
    livemode: active.livemode,
    account: await ownAccount(appId, active),
  };
}

/** The account kept for one plane, also when the plane is active but not set up. */
export async function getParkedMerchantAccount(
  appId: string,
  livemode: boolean,
): Promise<MerchantAccount | null> {
  return ownAccount(appId, await getMerchantConnectPlane(appId, livemode));
}

/** Whether Stripe lets this account take payments now. */
export function isMerchantAccountReady(
  account: MerchantAccount | null | undefined,
): account is MerchantAccount {
  return Boolean(account?.chargesEnabled && account.detailsSubmitted);
}

/** Resolve Merchant Connect livemode from app billing config (default live). */
export function appStripeLivemode(
  config: { stripeLivemode?: boolean | null } | null | undefined,
): boolean {
  return config?.stripeLivemode !== false;
}

export type ResolveAppLivemodeForWebhook = (
  clientId: string,
) => Promise<boolean>;

let resolveAppLivemodeForWebhookForTests: ResolveAppLivemodeForWebhook | null =
  null;

/**
 * Test-only override for webhook plane livemode checks (PM restore).
 * Always `null` (inert) outside NODE_ENV=test.
 */
export function __setResolveAppLivemodeForWebhookForTests(
  fn: ResolveAppLivemodeForWebhook | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__setResolveAppLivemodeForWebhookForTests is only available in test",
    );
  }
  resolveAppLivemodeForWebhookForTests = fn;
}

/**
 * True only when `expectedLivemode` is the app's *active* stripeLivemode.
 * Payment-method restore must use this. A parked-plane `pm_` belongs to the
 * parked Connect customer; promoting it on the active plane applies the wrong
 * card or fails Stripe default-PM promotion with HTTP 500 and retries.
 */
export async function appActiveLivemodeMatchesWebhookPlane(
  clientId: string,
  expectedLivemode: boolean,
): Promise<boolean> {
  if (resolveAppLivemodeForWebhookForTests) {
    const appLivemode = await resolveAppLivemodeForWebhookForTests(clientId);
    return appLivemode === expectedLivemode;
  }
  const active = await readActivePlane(clientId);
  return (active?.livemode ?? true) === expectedLivemode;
}

/**
 * True when the webhook ingress plane is one this app owns — the *active*
 * stripeLivemode, or a *parked* plane in `app_stripe_connect_accounts`.
 *
 * After a Live↔Sandbox switch (#480), in-flight Connect Checkout / auto-topup
 * webhooks still arrive on the plane that collected the payment. Rejecting
 * them with HTTP 200 `livemode_mismatch` prevents Stripe retries and silently
 * drops prepaid credits. Settlement passes that webhook livemode into the
 * grant so `eu_` / `sbx_eu_` follows the payment, not the active plane.
 *
 * Do not use this for payment-method restore. Use
 * {@link appActiveLivemodeMatchesWebhookPlane}.
 */
export async function appLivemodeMatchesWebhookPlane(
  clientId: string,
  expectedLivemode: boolean,
): Promise<boolean> {
  if (await appActiveLivemodeMatchesWebhookPlane(clientId, expectedLivemode)) {
    return true;
  }
  // The test seam stands in for the active plane only.
  if (resolveAppLivemodeForWebhookForTests) {
    return false;
  }
  const parked = await getMerchantConnectPlane(clientId, expectedLivemode);
  return parked != null;
}

/**
 * Which Stripe plane (active or parked) owns this Connected Account for the
 * app, if any. Used so plane-switch does not drop in-flight Connect settlements.
 * A previous owner's account can match for settlement while still recorded.
 * Replacing it in the same mode loses that association. See the rollback
 * guidance in docs/adr-owner-vs-app-billing.md.
 */
export async function resolveMerchantConnectAccountPlane(
  clientId: string,
  connectedAccountId: string,
): Promise<{ livemode: boolean } | null> {
  const accountId = connectedAccountId.trim();
  if (!accountId) {
    return null;
  }
  const appId = clientId.trim();
  if (!appId) {
    return null;
  }

  const active = await readActivePlane(appId);
  if (active?.stripeConnectedAccountId?.trim() === accountId) {
    return { livemode: active.livemode };
  }

  const parkedRows = await db
    .select({
      livemode: appStripeConnectAccounts.livemode,
    })
    .from(appStripeConnectAccounts)
    .where(
      and(
        eq(appStripeConnectAccounts.clientId, appId),
        eq(
          sql`btrim(${appStripeConnectAccounts.stripeConnectedAccountId})`,
          accountId,
        ),
      ),
    )
    .limit(1);
  const parked = parkedRows[0];
  if (!parked) {
    return null;
  }
  return { livemode: parked.livemode };
}

export type MerchantConnectPlane =
  typeof appStripeConnectAccounts.$inferSelect;

/** Drizzle handle inside a transaction (or the global `db`). */
export type ConnectDb = Pick<Db, "select" | "insert" | "update" | "delete">;

/** Parked Merchant Connect state for one Stripe plane, if the app onboarded it. */
export async function getMerchantConnectPlane(
  clientId: string,
  livemode: boolean,
): Promise<MerchantConnectPlane | null> {
  const rows = await db
    .select()
    .from(appStripeConnectAccounts)
    .where(
      and(
        eq(appStripeConnectAccounts.clientId, clientId),
        eq(appStripeConnectAccounts.livemode, livemode),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export function connectPaymentsOnlyEnabled(
  config: { connectPaymentsOnly?: boolean | null } | null | undefined,
): boolean {
  if (process.env.STRIPE_CONNECT_PAYMENTS_ONLY?.trim() === "1") {
    return true;
  }
  return Boolean(config?.connectPaymentsOnly);
}
