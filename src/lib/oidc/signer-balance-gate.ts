import type {
  BalanceCheck,
  UsageIdentity,
} from "@pymthouse/clearinghouse-identity-webhook/protocol";
import {
  REMOTE_SIGNER_ERROR_CODE,
  REMOTE_SIGNER_HTTP_STATUS,
  WebhookError,
} from "@pymthouse/clearinghouse-identity-webhook/protocol";
import { parseUsdMicros } from "@pymthouse/clearinghouse-identity-webhook/balance-gate";
import { createAsyncTtlCache } from "@/lib/async-ttl-cache";
import {
  BILLING_REASON_MESSAGE,
  type BillingReason,
} from "@/lib/billing/billing-state";
import { resolveAllowsOverageInvoicing } from "@/lib/billing/overage-invoicing";
import { scheduleInvoiceTrigger } from "@/lib/billing/invoice-trigger";
import {
  resolveSoftNegativeGate,
  softNegativeDenyReason,
} from "@/lib/billing/soft-negative-gate";
import { isM4BalanceApp } from "@/lib/clearinghouse/authority";
import { isHostedAdminClientAvailable } from "@/lib/openmeter/admin-client";
import {
  signerSpendableCacheSubject,
  signerSpendableLookupSubject,
} from "@/lib/openmeter/billing-identity";
import { getSpendableUsdMicros } from "@/lib/openmeter/spendable-allowance";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import {
  tryAutoTopUpIfEnabled,
  type AutoTopUpResult,
} from "@/lib/stripe/auto-topup";

const DEFAULT_EXPIRY_TTL_SECONDS = 60;
const DEFAULT_BALANCE_CACHE_TTL_SECONDS = 20;
const DEFAULT_OVERAGE_CACHE_TTL_SECONDS = 20;
const BALANCE_CACHE_MAX_ENTRIES = 1000;
const MIN_BALANCE_USD_MICROS = 1n;

function resolvePositiveSecondsEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

/** Whole seconds for the webhook `expiry` cap that forces go-livepeer to reauthorize. */
function resolveExpiryTtlSeconds(): number {
  const ttl = resolvePositiveSecondsEnv(
    "SIGNER_BALANCE_REAUTH_TTL_SECONDS",
    DEFAULT_EXPIRY_TTL_SECONDS,
  );
  return Number.isInteger(ttl) && ttl > 0 ? ttl : DEFAULT_EXPIRY_TTL_SECONDS;
}

export type SpendableBalanceCache = {
  get: (identity: UsageIdentity) => Promise<string | null>;
  seed: (clientId: string, usageSubject: string, value: string) => void;
};

function cacheKey(clientId: string, usageSubject: string): string {
  return `${clientId}\u0000${usageSubject}`;
}

/**
 * Short-lived keyed cache with singleflight for spendable-balance lookups
 * (issue #248). Concurrent webhook calls for the same identity share one
 * OpenMeter/Neon fan-out, and repeat calls within the TTL are served from
 * memory. Failed lookups are never cached, so transient errors retry.
 */
export function createSpendableBalanceCache(options: {
  ttlSeconds: number;
  getBalance: (identity: UsageIdentity) => Promise<string | null>;
  now?: () => number;
  /** Override for tests; production uses {@link BALANCE_CACHE_MAX_ENTRIES}. */
  maxEntries?: number;
}): SpendableBalanceCache {
  const cache = createAsyncTtlCache<string | null>({
    ttlSeconds: options.ttlSeconds,
    maxEntries: options.maxEntries ?? BALANCE_CACHE_MAX_ENTRIES,
    now: options.now,
  });

  return {
    seed(clientId, usageSubject, value) {
      cache.seed(
        cacheKey(clientId, signerSpendableCacheSubject(usageSubject)),
        value,
      );
    },
    get(identity) {
      const cacheSubject = signerSpendableCacheSubject(identity.usage_subject);
      const lookupSubject = signerSpendableLookupSubject(identity.usage_subject);
      return cache.get(cacheKey(identity.client_id, cacheSubject), () =>
        options.getBalance({
          ...identity,
          usage_subject: lookupSubject,
        }),
      );
    },
  };
}

/**
 * Spendable allowance for a verified signer identity: prepaid credits plus any
 * remaining plan usage discount for the current cycle. Values are integer
 * micros — {@link getSpendableUsdMicros} already ceils fractional meter sums
 * once at the read boundary (exact ingest, no per-ticket ceil).
 */
async function readIdentityBalanceUsdMicros(
  identity: UsageIdentity,
): Promise<string | null> {
  return getSpendableUsdMicros({
    clientId: identity.client_id,
    externalUserId: identity.usage_subject,
  });
}

/** Process-local cache shared by mint (seed) and the webhook balance gate. */
let sharedSpendableCache: SpendableBalanceCache | null = null;

function getSharedSpendableCache(): SpendableBalanceCache {
  sharedSpendableCache ??= createSpendableBalanceCache({
    ttlSeconds: resolvePositiveSecondsEnv(
      "SIGNER_BALANCE_CACHE_TTL_SECONDS",
      DEFAULT_BALANCE_CACHE_TTL_SECONDS,
    ),
    getBalance: readIdentityBalanceUsdMicros,
  });
  return sharedSpendableCache;
}

let sharedOverageCache: ReturnType<
  typeof createAsyncTtlCache<boolean>
> | null = null;

function getSharedOverageCache() {
  sharedOverageCache ??= createAsyncTtlCache<boolean>({
    ttlSeconds: resolvePositiveSecondsEnv(
      "SIGNER_OVERAGE_CACHE_TTL_SECONDS",
      DEFAULT_OVERAGE_CACHE_TTL_SECONDS,
    ),
    maxEntries: BALANCE_CACHE_MAX_ENTRIES,
  });
  return sharedOverageCache;
}

/** Seed the webhook balance cache after mint so the same request skips a re-fetch. */
export function seedSignerSpendableBalance(
  clientId: string,
  usageSubject: string,
  value: string,
): void {
  getSharedSpendableCache().seed(clientId, usageSubject, value);
}

/** Seed overage eligibility (tests / mint warm-path). */
export function seedSignerOverageEligibility(
  clientId: string,
  usageSubject: string,
  allows: boolean,
): void {
  getSharedOverageCache().seed(
    cacheKey(clientId, signerSpendableCacheSubject(usageSubject)),
    allows,
  );
}

/** Test-only: clear process-local caches between suite runs. */
export function __resetSignerBalanceCachesForTests(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__resetSignerBalanceCachesForTests is only available in test");
  }
  sharedSpendableCache = null;
  sharedOverageCache = null;
}

function insufficientBalance(reason: BillingReason): WebhookError {
  // The webhook wire has no separate machine field beyond `code`, which
  // go-livepeer matches on, so the reason has to ride in the message.
  return new WebhookError(BILLING_REASON_MESSAGE[reason], {
    status: REMOTE_SIGNER_HTTP_STATUS.INSUFFICIENT_BALANCE,
    code: REMOTE_SIGNER_ERROR_CODE.INSUFFICIENT_BALANCE,
  });
}

async function identityAllowsOverage(identity: UsageIdentity): Promise<boolean> {
  const cacheSubject = signerSpendableCacheSubject(identity.usage_subject);
  const lookupSubject = signerSpendableLookupSubject(identity.usage_subject);
  return getSharedOverageCache().get(
    cacheKey(identity.client_id, cacheSubject),
    () =>
      resolveAllowsOverageInvoicing({
        clientId: identity.client_id,
        externalUserId: lookupSubject,
      }),
  );
}

/**
 * Build the live balance gate for the remote-signer webhook. Returns undefined
 * when hosted billing is not configured, so self-hosted / metering-off
 * deployments authorize on identity alone (matching the mint gate's behavior).
 *
 * When spendable is below the minimum, the same mode-aware overage predicate as
 * mint unlocks authorization (owner Paid+PM under rollup; Connect PM under
 * merchant) so mid-stream `/generate-live-payment` does not 483.
 */
export function buildSignerBalanceCheck(): BalanceCheck | undefined {
  if (!isHostedAdminClientAvailable()) {
    return undefined;
  }
  const cache = getSharedSpendableCache();
  const expiryTtlSeconds = resolveExpiryTtlSeconds();
  const authorize = () => ({ expiry: Math.floor(Date.now() / 1000) + expiryTtlSeconds });

  // Custom gate (not createBalanceGate): zero spendable may still authorize.
  // Soft-negative may still allow past prepaid $0 when overage-eligible;
  // scheduleInvoiceTrigger raises OM gathering mid-cycle asynchronously.
  return async function checkBalance(ctx) {
    await refuseMovedSigning(ctx.identity);
    const balance = await readSpendableBalance(cache, ctx.identity);
    if (balance >= MIN_BALANCE_USD_MICROS) {
      return authorize();
    }

    const lookupSubject = signerSpendableLookupSubject(ctx.identity.usage_subject);
    const topUp = await autoTopUpBeforeOverage(ctx.identity, lookupSubject);
    if (topUp === "charged") {
      return authorize();
    }
    if (topUp === "funding_pending") {
      // Charged, but nothing is spendable until the webhook credits it.
      throw insufficientBalance("overage_not_available");
    }

    const decision = await softNegativeDecision(ctx.identity, lookupSubject, balance);
    if (!decision.allow) {
      console.warn(
        `[remote-signer] soft-negative deny client_id=${sanitizeForLog(ctx.identity.client_id)} subject=${sanitizeForLog(ctx.identity.usage_subject)} reason=${decision.denyReason} overageEligible=${decision.allowsOverage}`,
      );
      throw insufficientBalance(decision.denyReason);
    }

    // Soft-negative still allows: raise OM invoice asynchronously so
    // settlement / Stripe app can collect before the debt ceiling.
    scheduleInvoiceTrigger({
      clientId: ctx.identity.client_id,
      externalUserId: lookupSubject,
    });
    return authorize();
  };
}

function billingUnavailable(message: string): WebhookError {
  return new WebhookError(message, {
    status: REMOTE_SIGNER_HTTP_STATUS.BILLING_UNAVAILABLE,
    code: REMOTE_SIGNER_ERROR_CODE.BILLING_UNAVAILABLE,
  });
}

/** The identity's spendable balance in USD micros; a lookup failure is a 503. */
async function readSpendableBalance(
  cache: SpendableBalanceCache,
  identity: UsageIdentity,
): Promise<bigint> {
  let rawBalance: string | null;
  try {
    rawBalance = await cache.get(identity);
  } catch (err) {
    // Name the identity: the client only ever sees a bare 503, so this line
    // is the sole record of which customer's lookup failed. Sanitize so
    // token/user identity material cannot forge log lines (CWE-117).
    console.warn(
      `[remote-signer] live balance check failed client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)}:`,
      sanitizeForLog(err),
    );
    throw billingUnavailable("billing balance lookup failed");
  }

  const balance = parseUsdMicros(rawBalance);
  if (balance === null) {
    console.warn(
      `[remote-signer] live balance check failed client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)}:`,
      sanitizeForLog(`balance is not an integer micros value: ${String(rawBalance)}`),
    );
    throw billingUnavailable("billing balance unavailable");
  }
  return balance;
}

/**
 * M4 apps: their balance is in the clearinghouse and their work runs through
 * the worker, never this signer. Deny at every OpenMeter balance, before it is
 * read: a positive one would otherwise stay spendable after the app moved, and
 * auto-top-up or overage would charge for credit M4 never sees.
 */
async function refuseMovedSigning(identity: UsageIdentity): Promise<void> {
  let m4App: boolean;
  try {
    m4App = await isM4BalanceApp(identity.client_id);
  } catch (err) {
    console.warn(
      `[remote-signer] balance authority lookup failed client_id=${sanitizeForLog(identity.client_id)}:`,
      sanitizeForLog(err),
    );
    throw billingUnavailable("billing balance lookup failed");
  }
  if (m4App) {
    throw insufficientBalance("signing_moved");
  }
}

/**
 * Match mint: try auto-top-up before soft-negative overage. Users with a
 * saved card are overage-eligible, which would otherwise skip reload and only
 * raise pending_usage / mid-cycle invoices. A failure falls through to the
 * overage decision.
 */
async function autoTopUpBeforeOverage(
  identity: UsageIdentity,
  lookupSubject: string,
): Promise<AutoTopUpResult["status"] | "failed"> {
  try {
    const topped = await tryAutoTopUpIfEnabled({
      publicClientId: identity.client_id,
      externalUserId: lookupSubject,
    });
    if (topped.status === "charged") {
      seedSignerSpendableBalance(identity.client_id, identity.usage_subject, topped.grantedUsdMicros);
      return topped.status;
    }
    console.info(
      `[remote-signer] auto-top-up ${topped.status} client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)} reason=${"reason" in topped ? topped.reason : "funding_pending"}`,
    );
    return topped.status;
  } catch (err) {
    console.warn(
      `[remote-signer] auto-top-up failed client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)}:`,
      sanitizeForLog(err),
    );
    return "failed";
  }
}

type SoftNegativeDecision = {
  allow: boolean;
  allowsOverage: boolean;
  denyReason: BillingReason;
};

/** Whether a subject past prepaid $0 may keep signing on soft-negative overage. */
async function softNegativeDecision(
  identity: UsageIdentity,
  lookupSubject: string,
  balance: bigint,
): Promise<SoftNegativeDecision> {
  let allowsOverage = false;
  try {
    allowsOverage = await identityAllowsOverage(identity);
  } catch (err) {
    console.warn(
      `[remote-signer] overage check failed client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)}:`,
      sanitizeForLog(err),
    );
  }

  try {
    const softGate = await resolveSoftNegativeGate({
      clientId: identity.client_id,
      externalUserId: lookupSubject,
      spendableUsdMicros: balance,
      allowsOverageInvoicing: allowsOverage,
    });
    const hasDefaultPaymentMethod =
      softGate.allow || allowsOverage
        ? null
        : await chargeablePaymentMethod(identity.client_id, lookupSubject);
    return {
      allow: softGate.allow,
      allowsOverage,
      denyReason: softNegativeDenyReason({
        allowsOverageInvoicing: allowsOverage,
        hasDefaultPaymentMethod,
        unbilledDebtUsdMicros: softGate.unbilledDebtUsdMicros,
        softNegativeUsdMicros: softGate.softNegativeUsdMicros,
        externalUserId: lookupSubject,
      }),
    };
  } catch (err) {
    console.warn(
      `[remote-signer] soft-negative check failed client_id=${sanitizeForLog(identity.client_id)} subject=${sanitizeForLog(identity.usage_subject)}:`,
      sanitizeForLog(err),
    );
    // Overage-eligible subjects stay authorized when the ceiling lookup
    // throws — same fail-open as resolveSoftNegativeGate's debt path.
    return { allow: allowsOverage, allowsOverage, denyReason: "overage_not_available" };
  }
}

/** Whether the end user has a chargeable card; null when it cannot be read. */
async function chargeablePaymentMethod(clientId: string, externalUserId: string): Promise<boolean | null> {
  try {
    const { appUserHasChargeablePaymentMethod } = await import("@/lib/openmeter/app-user-payment-method");
    return await appUserHasChargeablePaymentMethod({ clientId, externalUserId });
  } catch {
    return null;
  }
}
