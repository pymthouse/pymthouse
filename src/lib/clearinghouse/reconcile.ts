/**
 * Finish prepaid receipts Stripe will not redeliver.
 *
 * Leases due receipts (`received`, `grant_applied` or `retry_due` whose
 * `next_attempt_at` has passed; fresh steps carry a grace period so the
 * webhook that wrote them is not raced) and replays the saga with the same
 * operation refs. Bounded per call; schedule it (README) rather than loop.
 *
 * Receipts are leased one at a time, just before each is processed, so a
 * lease never runs out while it waits behind earlier receipts in the batch.
 */
import { RetryableCreditError } from "@/lib/clearinghouse/errors";
import {
  advanceReceipt,
  defaultCreditDeps,
  RECEIPT_LEASE_MS,
  type CreditDeps,
  type CreditOutcome,
} from "@/lib/clearinghouse/prepaid-credit";
import type { PrepaidReceipt } from "@/lib/clearinghouse/receipts";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export const DEFAULT_RECONCILE_BATCH = 25;
export const MAX_RECONCILE_BATCH = 200;

export type ReconcileSummary = {
  leased: number;
  completed: number;
  needsOperator: number;
  /** Parked by a tenancy check (for example a plane rebound since payment); a person decides. */
  held: number;
  retryDue: number;
  inProgress: number;
  failed: number;
};

export async function reconcilePrepaidReceipts(
  options: { limit?: number } = {},
  deps: CreditDeps = defaultCreditDeps,
): Promise<ReconcileSummary> {
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_RECONCILE_BATCH, MAX_RECONCILE_BATCH));
  const summary: ReconcileSummary = {
    leased: 0,
    completed: 0,
    needsOperator: 0,
    held: 0,
    retryDue: 0,
    inProgress: 0,
    failed: 0,
  };
  while (summary.leased < limit) {
    const now = deps.now();
    const [receipt] = await deps.store.leaseDue(now, new Date(now.getTime() + RECEIPT_LEASE_MS), 1);
    if (!receipt) break;
    summary.leased += 1;
    summary[await replay(receipt, deps)] += 1;
  }
  return summary;
}

type ReplayResult = Exclude<keyof ReconcileSummary, "leased">;

const RESULT_OF_OUTCOME: Record<CreditOutcome["status"], ReplayResult> = {
  completed: "completed",
  needs_operator: "needsOperator",
  held: "held",
  in_progress: "inProgress",
};

/** Advance one leased receipt and name the summary counter it lands in. */
async function replay(receipt: PrepaidReceipt, deps: CreditDeps): Promise<ReplayResult> {
  try {
    return RESULT_OF_OUTCOME[(await advanceReceipt(receipt, deps)).status];
  } catch (err) {
    if (err instanceof RetryableCreditError) return "retryDue";
    // A database error mid-step: the lease expires and a later run retries.
    console.error(
      "[clearinghouse-reconcile] receipt failed",
      sanitizeForLog(receipt.paymentIntentId),
      sanitizeForLog(err instanceof Error ? err.message : String(err)),
    );
    return "failed";
  }
}
