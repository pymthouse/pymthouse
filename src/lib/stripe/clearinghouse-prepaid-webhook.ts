/**
 * Stripe webhook dispatch for M4-pinned prepaid payments.
 *
 * Parses the signed event, binds it to its app and Stripe account, then hands
 * it to the prepaid credit saga. Returns an HTTP status and body; the route
 * only wraps them. Status policy:
 *   400  the object can never fund M4 as sent (Stripe retries, then gives up)
 *   500  transient; the receipt is durable in retry_due and Stripe redelivers
 *   200  everything else: completed, in progress, needs_operator, held
 */
import {
  loadAppBalanceBinding,
  planeTenancyHold,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import { InvalidPayment, PaymentConflict, RetryableCreditError } from "@/lib/clearinghouse/errors";
import {
  creditPrepaidPayment,
  defaultCreditDeps,
  holdPrepaidPayment,
  type CreditDeps,
  type CreditOutcome,
} from "@/lib/clearinghouse/prepaid-credit";
import { APP_DELETED_HOLD, type PrepaidPayment } from "@/lib/clearinghouse/receipts";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { parseM4Prepaid } from "@/lib/stripe/m4-prepaid-event";
import { ownerTopUpTenancyDenial } from "@/lib/stripe/topup-ownership";
import type { StripeWebhookSecretKind } from "@/lib/stripe/webhook";

const TAG = "[stripe-webhook]";

export type PrepaidWebhookDeps = {
  loadBinding: (clientId: string) => Promise<AppBalanceBinding | null>;
  ownerDenial: typeof ownerTopUpTenancyDenial;
  /** Plane of `account` when it is (or was) the app's Connected Account. */
  connectPlane: (appId: string, account: string) => Promise<{ livemode: boolean } | null>;
  credit: CreditDeps;
};

async function resolveConnectPlane(appId: string, account: string) {
  const { resolveMerchantConnectAccountPlane } = await import("@/lib/stripe/merchant-connect");
  return resolveMerchantConnectAccountPlane(appId, account);
}

export const defaultPrepaidWebhookDeps: PrepaidWebhookDeps = {
  loadBinding: loadAppBalanceBinding,
  ownerDenial: ownerTopUpTenancyDenial,
  connectPlane: resolveConnectPlane,
  credit: defaultCreditDeps,
};

export type PrepaidWebhookResponse = { status: number; body: Record<string, unknown> };

function settled(outcome: CreditOutcome): PrepaidWebhookResponse {
  const paymentIntentId = outcome.receipt.paymentIntentId;
  switch (outcome.status) {
    case "completed":
      return { status: 200, body: { received: true, credited: true, paymentIntentId } };
    case "needs_operator":
      return { status: 200, body: { received: true, credited: false, needsOperator: true, paymentIntentId } };
    case "held":
      return {
        status: 200,
        body: { received: true, credited: false, held: true, reason: outcome.receipt.lastError, paymentIntentId },
      };
    default:
      return { status: 200, body: { received: true, credited: false, pending: true, paymentIntentId } };
  }
}

function invalid(err: InvalidPayment): PrepaidWebhookResponse {
  console.warn(TAG, "clearinghouse prepaid payment rejected:", sanitizeForLog(err.message));
  const error = err instanceof PaymentConflict ? "prepaid_payment_conflict" : "invalid_prepaid_payment";
  return { status: 400, body: { error } };
}

/** Tenancy for one payment. Returns a hold reason, or throws InvalidPayment. */
async function checkTenancy(
  input: { secretKind: StripeWebhookSecretKind; livemode: boolean },
  parsed: NonNullable<ReturnType<typeof parseM4Prepaid>>,
  binding: AppBalanceBinding,
  deps: PrepaidWebhookDeps,
): Promise<string | null> {
  if (parsed.ownerUserId) {
    const denial = await deps.ownerDenial({
      secretKind: input.secretKind,
      account: parsed.account,
      clientId: parsed.payment.clientId,
      ownerUserId: parsed.ownerUserId,
    });
    if (denial) return denial;
  } else {
    if (!parsed.account || input.secretKind !== "connect") {
      throw new InvalidPayment("An end-user prepaid payment must be Connect-signed");
    }
    const plane = await deps.connectPlane(binding.appId, parsed.account);
    if (plane?.livemode !== input.livemode) {
      throw new InvalidPayment("Payment account or Stripe plane mismatch");
    }
  }
  // Only this payment's plane may be funded; never fall back to the other
  // plane's grant. The tenant was pinned at payment creation.
  return planeTenancyHold(binding, input.livemode, parsed.payment.tenantId);
}

/** Null when the event is not an M4 prepaid payment (legacy handlers continue). */
export async function handleClearinghousePrepaidEvent(
  input: { rawBody: string; secretKind: StripeWebhookSecretKind; livemode: boolean },
  deps: PrepaidWebhookDeps = defaultPrepaidWebhookDeps,
): Promise<PrepaidWebhookResponse | null> {
  try {
    const parsed = parseM4Prepaid(input.rawBody, input.livemode);
    if (!parsed) return null;
    const binding = await deps.loadBinding(parsed.payment.clientId);
    if (!binding) {
      // The app was deleted after this payment was created. The money is
      // captured, so record it for an operator instead of dropping it.
      return settled(await holdPrepaidPayment({ ...parsed.payment, appId: null }, APP_DELETED_HOLD, deps.credit));
    }
    const payment: PrepaidPayment = { ...parsed.payment, appId: binding.appId };
    const holdReason = await checkTenancy(input, parsed, binding, deps);
    const outcome = holdReason
      ? await holdPrepaidPayment(payment, holdReason, deps.credit)
      : await creditPrepaidPayment(payment, deps.credit);
    return settled(outcome);
  } catch (err) {
    if (err instanceof InvalidPayment) return invalid(err);
    const message = err instanceof Error ? err.message : String(err);
    if (!(err instanceof RetryableCreditError)) {
      console.error(TAG, "clearinghouse prepaid payment failed:", sanitizeForLog(message));
    }
    return { status: 500, body: { error: "handler_failed" } };
  }
}
