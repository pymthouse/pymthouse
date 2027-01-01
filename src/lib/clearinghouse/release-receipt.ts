/**
 * Operator release of a parked prepaid receipt.
 *
 * Moves a `needs_operator` or `held` receipt back to `retry_due` with
 * `next_attempt_at = now`, so the next reconcile run replays it with the same
 * operation refs. Who released it and why is prepended to `last_error` (the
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
};

const defaultReleaseDeps: ReleaseDeps = {
  store: drizzleReceiptStore,
  loadBinding: loadAppBalanceBinding,
  now: () => new Date(),
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AUTHORIZATION_NONCE = /^0x[0-9a-fA-F]{64}$/;

/**
 * A receipt id is `<live|sbx>:<account>:<payment>`. Stripe: `<acct_…|platform>:<pi_…>`.
 * USDC: `<collector address>:<authorization nonce>`.
 */
export function formatReceiptId(key: ReceiptKey): string {
  return `${key.livemode ? "live" : "sbx"}:${key.accountRef}:${key.paymentRef}`;
}

export function parseReceiptId(id: string): ReceiptKey {
  const [plane, account = "", payment = "", ...rest] = id.trim().split(":");
  const stripe = (account === PLATFORM_STRIPE_ACCOUNT || account.startsWith("acct_")) && payment.startsWith("pi_");
  const usdc = ADDRESS.test(account) && AUTHORIZATION_NONCE.test(payment);
  if (rest.length || (plane !== "live" && plane !== "sbx") || !(stripe || usdc)) {
    throw new ReceiptReleaseError(
      "invalid_receipt_id",
      "Receipt id must be <live|sbx>:<acct_…|platform>:<pi_…> or <live|sbx>:<collector address>:<authorization nonce>",
    );
  }
  return { livemode: plane === "live", accountRef: account, paymentRef: payment };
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
  return released;
}
