/**
 * Prepaid credit saga: a verified, captured Stripe payment funds M4 in two
 * idempotent legs, recorded step by step in a durable receipt.
 *
 *   end_user_prepaid         grant leg, then allocation leg (gross of fees)
 *   developer_grant_funding  grant leg only (owner/developer top-ups)
 *   sandbox_grant_funding    grant leg only: an owner's live payment for the app's sandbox grant
 *
 * A Stripe test-mode payment funds no grant unless test payments may (test-funding.ts, staging only):
 * a sandbox user's payment then skips the grant leg and its allocation leg draws on what the owner put
 * in the app's sandbox grant, held when that is short; an owner's test payment is held.
 *
 * States: received → grant_applied → completed (grant-only skips straight to
 * completed), plus retry_due (transient failure, replayed later),
 * needs_operator (M4 refused or conflicted; money captured, a person decides)
 * and held (captured, but the payment failed tenancy checks; never funded
 * automatically). Every transition persists attempts, last_error and
 * next_attempt_at, and every replay sends the same operation refs.
 */
import { loadAppBalanceBinding, planeTenancyHold } from "@/lib/clearinghouse/authority";
import { m4Client, type M4Failure, type M4Port } from "@/lib/clearinghouse/m4-client";
import { buildOperationRef, operationRefPlane, type OperationRefKind } from "@/lib/clearinghouse/operation-refs";
import { PaymentConflict, RetryableCreditError } from "@/lib/clearinghouse/errors";
import { testPaymentsFundGrants } from "@/lib/clearinghouse/test-funding";
import {
  APP_DELETED_HOLD,
  drizzleReceiptStore,
  fenceOf,
  fundedLivemode,
  receiptKey,
  samePayment,
  type PrepaidPayment,
  type PrepaidReceipt,
  type ReceiptPatch,
  type ReceiptStore,
} from "@/lib/clearinghouse/receipts";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

const TAG = "[clearinghouse-prepaid]";

/** Reconcile leaves a freshly written step alone this long (the webhook owns it). */
export const RECONCILE_GRACE_MS = 5 * 60_000;
/** A worker's exclusive window on one receipt; longer than three M4 calls. */
export const RECEIPT_LEASE_MS = 2 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 6 * 60 * 60_000;

export type CreditDeps = {
  store: ReceiptStore;
  m4: M4Port;
  now: () => Date;
  /** Why the receipt's pinned tenant must not be funded now, or null; read uncached. */
  tenancyHold: (receipt: PrepaidReceipt) => Promise<string | null>;
  /** Whether a test-mode payment may fund a grant (staging only). */
  testPaymentsFundGrants: () => boolean;
};

export const defaultCreditDeps: CreditDeps = {
  store: drizzleReceiptStore,
  m4: m4Client,
  now: () => new Date(),
  tenancyHold: async (receipt) =>
    receipt.appId
      ? planeTenancyHold(await loadAppBalanceBinding(receipt.appId), fundedLivemode(receipt), receipt.tenantId)
      : APP_DELETED_HOLD,
  testPaymentsFundGrants: () => testPaymentsFundGrants(),
};

export type CreditOutcome = {
  status: "completed" | "needs_operator" | "held" | "in_progress";
  receipt: PrepaidReceipt;
};

/** Capped exponential backoff: 1m, 2m, 4m … 6h. `attempts` counts failures so far (≥ 1). */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 20));
  return Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_CAP_MS);
}

export function grantOperationRef(receipt: PrepaidPayment): string {
  const kind: OperationRefKind = receipt.purpose === "end_user_prepaid" ? "prepaid-grant" : "owner-grant";
  return paymentRef(kind, receipt);
}

export function allocationOperationRef(receipt: PrepaidPayment): string {
  return paymentRef("prepaid-alloc", receipt);
}

function paymentRef(kind: OperationRefKind, receipt: PrepaidPayment): string {
  return buildOperationRef({
    kind,
    plane: operationRefPlane(receipt.livemode),
    scope: receipt.stripeAccountId,
    id: receipt.paymentIntentId,
  });
}

function outcomeOf(receipt: PrepaidReceipt): CreditOutcome {
  switch (receipt.state) {
    case "completed":
    case "needs_operator":
    case "held":
      return { status: receipt.state, receipt };
    default:
      return { status: "in_progress", receipt };
  }
}

function assertSame(receipt: PrepaidReceipt, payment: PrepaidPayment): void {
  if (!samePayment(receipt, payment)) {
    throw new PaymentConflict("PaymentIntent already has a receipt with different funding details");
  }
}

function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

/**
 * Record a verified payment and advance it as far as it goes now. Throws
 * {@link PaymentConflict} for a changed replay and {@link RetryableCreditError}
 * after persisting `retry_due`.
 */
export async function creditPrepaidPayment(
  payment: PrepaidPayment,
  deps: CreditDeps = defaultCreditDeps,
): Promise<CreditOutcome> {
  const now = deps.now();
  const receipt = await deps.store.open(payment, {
    state: "received",
    lastError: null,
    nextAttemptAt: addMs(now, RECONCILE_GRACE_MS),
    now,
  });
  assertSame(receipt, payment);
  const claimed = await deps.store.claim(receiptKey(payment), now, addMs(now, RECEIPT_LEASE_MS));
  if (!claimed) {
    // Terminal, or another delivery holds the lease and will finish (or reconcile will).
    return outcomeOf((await deps.store.get(receiptKey(payment))) ?? receipt);
  }
  return advanceReceipt(claimed, deps);
}

/**
 * Record a captured payment that failed tenancy checks. It is never funded
 * automatically; an operator releases or refunds it.
 *
 * A receipt an earlier delivery already opened is parked too, as long as no
 * money has moved: it is claimed first, so a worker funding it right now is
 * never raced. Once its grant leg applied, the allocation leg still runs, since
 * it only moves that money within the same tenant.
 */
export async function holdPrepaidPayment(
  payment: PrepaidPayment,
  reason: string,
  deps: CreditDeps = defaultCreditDeps,
): Promise<CreditOutcome> {
  const now = deps.now();
  const receipt = await deps.store.open(payment, { state: "held", lastError: reason, nextAttemptAt: null, now });
  assertSame(receipt, payment);
  if (receipt.state === "held") {
    console.error(TAG, "payment held", sanitizeForLog(payment.paymentIntentId), sanitizeForLog(reason));
    return outcomeOf(receipt);
  }
  if (receipt.grantAppliedAt) {
    return outcomeOf(receipt);
  }
  const claimed = await deps.store.claim(receiptKey(payment), now, addMs(now, RECEIPT_LEASE_MS));
  if (!claimed || claimed.grantAppliedAt) {
    return outcomeOf(claimed ?? (await deps.store.get(receiptKey(payment))) ?? receipt);
  }
  return park(claimed, reason, deps);
}

/** Hold a receipt no money has moved for. */
async function park(receipt: PrepaidReceipt, reason: string, deps: CreditDeps): Promise<CreditOutcome> {
  const held = await move(receipt, { state: "held", lastError: reason, nextAttemptAt: null, leaseExpiresAt: null }, deps);
  if (!held) return lostRace(receipt, deps);
  console.error(TAG, "payment held", sanitizeForLog(receipt.paymentIntentId), sanitizeForLog(reason));
  return outcomeOf(held);
}

/** Advance a receipt the caller has leased. Used by the webhook and by reconcile. */
export async function advanceReceipt(leased: PrepaidReceipt, deps: CreditDeps = defaultCreditDeps): Promise<CreditOutcome> {
  if (SETTLED_STATES.has(leased.state)) {
    return outcomeOf(leased);
  }
  let receipt = leased;
  if (!receipt.grantAppliedAt) {
    if (!receipt.livemode && !deps.testPaymentsFundGrants()) return runSandboxDraw(receipt, deps);
    const step = await runGrantLeg(receipt, deps);
    if ("outcome" in step) return step.outcome;
    receipt = step.receipt;
  }
  return runAllocationLeg(receipt, deps);
}

/** The hold on an owner's test payment where test payments may not fund grants. */
export const TEST_PAYMENT_FUNDS_NO_GRANT = "test_payment_funds_no_grant: a test payment cannot fund a grant";

/**
 * A sandbox user's test payment: no grant leg. Its allocation leg moves the amount from the owner's funds in
 * the app's sandbox grant, so it is held when they are short (an operator releases it once the owner funds
 * the grant). An owner's test payment funds nothing and is held.
 */
async function runSandboxDraw(receipt: PrepaidReceipt, deps: CreditDeps): Promise<CreditOutcome> {
  if (receipt.purpose !== "end_user_prepaid") return park(receipt, TEST_PAYMENT_FUNDS_NO_GRANT, deps);
  const hold = await deps.tenancyHold(receipt);
  if (hold) return park(receipt, hold, deps);
  const refusal = await verifyAllocation(receipt, deps);
  if (refusal) return fail(receipt, refusal, deps);
  const grant = await deps.m4.getGrant(receipt.tenantId);
  if (grant.kind !== "applied") return fail(receipt, grant, deps);
  if (grant.value.unallocatedUsdMicros < receipt.amountUsdMicros) {
    return park(
      receipt,
      `sandbox_funds_short: the app's sandbox grant has ${grant.value.unallocatedUsdMicros} USD micros unallocated`,
      deps,
    );
  }
  return runAllocationLeg(receipt, deps);
}

/** States a lease never advances: done, or waiting for an operator. */
const SETTLED_STATES: ReadonlySet<PrepaidReceipt["state"]> = new Set(["completed", "needs_operator", "held"]);

/**
 * Fund the grant. A grant-only receipt completes here; an end-user receipt
 * checkpoints `grant_applied` and goes on to its allocation leg.
 *
 * The app's plane binding is re-read first, on every delivery and every
 * reconcile replay: a plane unbound or rebound since the payment was created
 * holds the receipt instead of funding the tenant it pinned.
 */
async function runGrantLeg(
  receipt: PrepaidReceipt,
  deps: CreditDeps,
): Promise<{ receipt: PrepaidReceipt } | { outcome: CreditOutcome }> {
  const hold = await deps.tenancyHold(receipt);
  if (hold) return { outcome: await park(receipt, hold, deps) };
  const endUser = receipt.purpose === "end_user_prepaid";
  if (endUser) {
    const refusal = await verifyAllocation(receipt, deps);
    if (refusal) return { outcome: await fail(receipt, refusal, deps) };
  }
  const grant = await deps.m4.fundGrant(receipt.tenantId, receipt.amountUsdMicros, grantOperationRef(receipt));
  if (grant.kind !== "applied") return { outcome: await fail(receipt, grant, deps) };
  const now = deps.now();
  const next = await move(
    receipt,
    endUser
      ? { state: "grant_applied", grantAppliedAt: now, lastError: null, nextAttemptAt: addMs(now, RECONCILE_GRACE_MS) }
      : { state: "completed", grantAppliedAt: now, completedAt: now, lastError: null, nextAttemptAt: null, leaseExpiresAt: null },
    deps,
  );
  if (!next) return { outcome: await lostRace(receipt, deps) };
  return endUser ? { receipt: next } : { outcome: outcomeOf(next) };
}

/** Fund the end user's allocation, after the grant leg has applied. */
async function runAllocationLeg(receipt: PrepaidReceipt, deps: CreditDeps): Promise<CreditOutcome> {
  if (receipt.purpose !== "end_user_prepaid" || !receipt.actorId || !receipt.allocationId) {
    // A grant-only receipt completes with its grant checkpoint, and the
    // schema requires an allocation on every end-user receipt.
    throw new Error("Prepaid receipt has no allocation leg to run");
  }
  const allocation = await deps.m4.fundAllocation(
    receipt.tenantId,
    receipt.actorId,
    receipt.allocationId,
    receipt.amountUsdMicros,
    allocationOperationRef(receipt),
  );
  if (allocation.kind !== "applied") return fail(receipt, allocation, deps);
  const done = await move(
    receipt,
    { state: "completed", completedAt: deps.now(), lastError: null, nextAttemptAt: null, leaseExpiresAt: null },
    deps,
  );
  return done ? outcomeOf(done) : lostRace(receipt, deps);
}

/** Before money moves: the actor in this tenant still holds the paid allocation. */
async function verifyAllocation(receipt: PrepaidReceipt, deps: CreditDeps): Promise<M4Failure | null> {
  const actor = await deps.m4.getActor(receipt.tenantId, receipt.actorId ?? "");
  if (actor.kind !== "applied") return actor;
  const a = actor.value;
  if (
    a.tenantId !== receipt.tenantId ||
    a.actorId !== receipt.actorId ||
    a.allocationId !== receipt.allocationId ||
    a.currency !== "USD" ||
    a.status === "revoked"
  ) {
    return { kind: "permanent", status: 200, detail: "The paid allocation is no longer the actor's active USD allocation" };
  }
  return null;
}

async function move(receipt: PrepaidReceipt, patch: ReceiptPatch, deps: CreditDeps): Promise<PrepaidReceipt | null> {
  return deps.store.transition(receiptKey(receipt), fenceOf(receipt), patch, deps.now());
}

async function lostRace(receipt: PrepaidReceipt, deps: CreditDeps): Promise<CreditOutcome> {
  return outcomeOf((await deps.store.get(receiptKey(receipt))) ?? receipt);
}

async function fail(receipt: PrepaidReceipt, failure: M4Failure, deps: CreditDeps): Promise<CreditOutcome> {
  const now = deps.now();
  const attempts = receipt.attempts + 1;
  const ref = sanitizeForLog(receipt.paymentIntentId);
  if (failure.kind === "transient") {
    await move(
      receipt,
      {
        state: "retry_due",
        attempts,
        lastError: failure.detail,
        nextAttemptAt: addMs(now, retryDelayMs(attempts)),
        leaseExpiresAt: null,
      },
      deps,
    );
    console.warn(TAG, "transient M4 failure; retry scheduled", ref, sanitizeForLog(failure.detail));
    throw new RetryableCreditError(failure.detail);
  }
  const detail = failure.kind === "conflict" ? `conflict: ${failure.detail}` : failure.detail;
  const parked = await move(
    receipt,
    { state: "needs_operator", attempts, lastError: detail, nextAttemptAt: null, leaseExpiresAt: null },
    deps,
  );
  console.error(TAG, "M4 refused prepaid funding; needs operator", ref, sanitizeForLog(detail));
  return parked ? outcomeOf(parked) : lostRace(receipt, deps);
}
