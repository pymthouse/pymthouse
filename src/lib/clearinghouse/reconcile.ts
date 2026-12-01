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
} from "@/lib/clearinghouse/prepaid-credit";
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
    try {
      const outcome = await advanceReceipt(receipt, deps);
      if (outcome.status === "completed") summary.completed += 1;
      else if (outcome.status === "needs_operator") summary.needsOperator += 1;
      else if (outcome.status === "held") summary.held += 1;
      else summary.inProgress += 1;
    } catch (err) {
      if (err instanceof RetryableCreditError) {
        summary.retryDue += 1;
        continue;
      }
      // A database error mid-step: the lease expires and a later run retries.
      summary.failed += 1;
      console.error(
        "[clearinghouse-reconcile] receipt failed",
        sanitizeForLog(receipt.paymentIntentId),
        sanitizeForLog(err instanceof Error ? err.message : String(err)),
      );
    }
  }
  return summary;
}
