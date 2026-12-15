/**
 * Operator release of a parked prepaid receipt.
 *
 * Moves a `needs_operator` or `held` receipt back to `retry_due` with
 * `next_attempt_at = now`, and publishes its `receipt.advance` command, so the
 * worker replays it with the same operation refs. Who released it and why is prepended to `last_error` (the
 * previous error is kept) and logged. Completed and in-flight receipts are
 * refused, and so is a receipt whose pinned tenant is not the one its Stripe
 * plane is bound to now: release never funds another plane's grant.
 */
import {
  loadAppBalanceBinding,
  tenantForPlane,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import {
  drizzleReceiptStore,
  fenceOf,
  fundedLivemode,
  PLATFORM_STRIPE_ACCOUNT,
  receiptKey,
  type PrepaidReceipt,
  type ReceiptKey,
  type ReceiptStore,
} from "@/lib/clearinghouse/receipts";
import { receiptAdvance } from "@/lib/events/command";
import { publishCommands, type CommandPublisher } from "@/lib/events/publish";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

const RELEASABLE = new Set(["needs_operator", "held"]);
const HISTORY_MAX = 2_000;

export type ReceiptReleaseErrorCode =
  | "invalid_receipt_id"
  | "not_found"
  | "already_completed"
  | "not_parked"
  | "tenant_mismatch"
  | "app_deleted"
  | "concurrent_change"
  | "not_published"
  | "invalid_request";

export class ReceiptReleaseError extends Error {
  constructor(
    readonly code: ReceiptReleaseErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type ReleaseDeps = {
  store: ReceiptStore;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  now: () => Date;
  publish: CommandPublisher;
};

const defaultReleaseDeps: ReleaseDeps = {
  store: drizzleReceiptStore,
  loadBinding: loadAppBalanceBinding,
  now: () => new Date(),
  publish: publishCommands,
};

/** A receipt id is `<live|sbx>:<acct_…|platform>:<pi_…>`. */
export function formatReceiptId(key: ReceiptKey): string {
  return `${key.livemode ? "live" : "sbx"}:${key.stripeAccountId}:${key.paymentIntentId}`;
}

export function parseReceiptId(id: string): ReceiptKey {
  const [plane, account, pi, ...rest] = id.trim().split(":");
  if (rest.length || (plane !== "live" && plane !== "sbx") || !pi?.startsWith("pi_")) {
    throw new ReceiptReleaseError("invalid_receipt_id", "Receipt id must be <live|sbx>:<acct_…|platform>:<pi_…>");
  }
  if (account !== PLATFORM_STRIPE_ACCOUNT && !account?.startsWith("acct_")) {
    throw new ReceiptReleaseError("invalid_receipt_id", "Receipt account must be acct_… or platform");
  }
  return { livemode: plane === "live", stripeAccountId: account, paymentIntentId: pi };
}

export async function releaseReceipt(
  key: ReceiptKey,
  input: { operator: string; reason: string },
  deps: ReleaseDeps = defaultReleaseDeps,
): Promise<PrepaidReceipt> {
  const operator = input.operator.trim();
  const reason = input.reason.trim();
  if (!operator || !reason) {
    throw new ReceiptReleaseError("invalid_request", "Both an operator and a reason are required");
  }
  const id = formatReceiptId(key);
  const receipt = await deps.store.get(receiptKey(key));
  if (!receipt) throw new ReceiptReleaseError("not_found", `No receipt ${id}`);
  if (receipt.state === "completed") {
    throw new ReceiptReleaseError("already_completed", `Receipt ${id} is already completed`);
  }
  if (!RELEASABLE.has(receipt.state)) {
    throw new ReceiptReleaseError("not_parked", `Receipt ${id} is ${receipt.state}; only needs_operator or held can be released`);
  }
  if (!receipt.appId) {
    throw new ReceiptReleaseError(
      "app_deleted",
      `Receipt ${id} belongs to a deleted app, so no tenant binding can fund it; refund it in Stripe or fund it by hand`,
    );
  }
  const binding = await deps.loadBinding(receipt.appId);
  const planeTenant = binding ? tenantForPlane(binding, fundedLivemode(receipt)) : null;
  if (planeTenant !== receipt.tenantId) {
    throw new ReceiptReleaseError(
      "tenant_mismatch",
      `Receipt ${id} funds tenant ${receipt.tenantId}, but its plane is bound to ${planeTenant ?? "no tenant"}; fix the binding first`,
    );
  }

  const now = deps.now();
  const note = `released by ${operator} at ${now.toISOString()} from ${receipt.state}: ${reason}`;
  const history = receipt.lastError ? `${note} | previous: ${receipt.lastError}` : note;
  const released = await deps.store.transition(
    receiptKey(key),
    fenceOf(receipt),
    {
      state: "retry_due",
      nextAttemptAt: now,
      leaseExpiresAt: null,
      lastError: history.slice(0, HISTORY_MAX),
    },
    now,
  );
  if (!released) {
    throw new ReceiptReleaseError("concurrent_change", `Receipt ${id} changed while releasing; read it again`);
  }
  console.info("[clearinghouse-release]", sanitizeForLog(id), sanitizeForLog(note));
  try {
    await deps.publish([receiptAdvance(key)]);
  } catch (err) {
    throw new ReceiptReleaseError(
      "not_published",
      `Receipt ${id} is released to retry_due, but its command was not published (${err instanceof Error ? err.message : String(err)}); ` +
        `publish it with scripts/clearinghouse-advance-receipts.ts --receipt ${id} --apply`,
    );
  }
  return released;
}
