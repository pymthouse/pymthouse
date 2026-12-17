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
import { builderAccountApp } from "@/lib/clearinghouse/builder-account";
import { InvalidPayment, PaymentConflict, RetryableCreditError } from "@/lib/clearinghouse/errors";
import {
  creditPrepaidPayment,
  defaultCreditDeps,
  holdPrepaidPayment,
  type CreditDeps,
  type CreditOutcome,
} from "@/lib/clearinghouse/prepaid-credit";
import { APP_DELETED_HOLD, fundedLivemode, type PrepaidPayment } from "@/lib/clearinghouse/receipts";
import { resolveConnectPaymentPlane } from "@/lib/merchant-profiles/connect-payments";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { parseM4Prepaid, type ParsedPrepaid } from "@/lib/stripe/m4-prepaid-event";
import { ownerTopUpTenancyDenial } from "@/lib/stripe/topup-ownership";
import type { StripeWebhookSecretKind } from "@/lib/stripe/webhook";

const TAG = "[stripe-webhook]";

export type PrepaidWebhookDeps = {
  loadBinding: (clientId: string) => Promise<AppBalanceBinding | null>;
  ownerDenial: typeof ownerTopUpTenancyDenial;
  /**
   * Plane the payment `stripePaymentId` was taken in, when `account` took it for the app:
   * from the payment's record, or the app's links for a payment made before records.
   */
  connectPlane: (
    appId: string,
    account: string,
    stripePaymentId: string,
  ) => Promise<{ livemode: boolean } | null>;
  /** Whether the app's users are builders, who pay PymtHouse itself (the platform default app). */
  isBuilderAccountApp: (appId: string) => Promise<boolean>;
  credit: CreditDeps;
};

async function isPlatformDefault(appId: string): Promise<boolean> {
  return (await builderAccountApp())?.developerAppId === appId;
}

export const defaultPrepaidWebhookDeps: PrepaidWebhookDeps = {
  loadBinding: loadAppBalanceBinding,
  ownerDenial: ownerTopUpTenancyDenial,
  connectPlane: resolveConnectPaymentPlane,
  isBuilderAccountApp: isPlatformDefault,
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

/**
 * An end user's payment is collected by whoever sells to them: a developer's app through its
 * Connected Account, or PymtHouse itself, on the platform account, for a builder's own account.
 * The plane is the signing account's, which parsing has matched to the event's.
 */
async function assertEndUserCollector(
  input: { secretKind: StripeWebhookSecretKind; livemode: boolean },
  parsed: Pick<ParsedPrepaid, "account" | "stripePaymentId">,
  appId: string,
  deps: PrepaidWebhookDeps,
): Promise<void> {
  const { account } = parsed;
  if (!account) {
    if (input.secretKind === "platform" && (await deps.isBuilderAccountApp(appId))) return;
    throw new InvalidPayment("An end-user prepaid payment must be Connect-signed, unless a builder paid PymtHouse");
  }
  if (input.secretKind !== "connect") {
    throw new InvalidPayment("An end-user prepaid payment must be Connect-signed");
  }
  const plane = await deps.connectPlane(appId, account, parsed.stripePaymentId);
  if (plane?.livemode !== input.livemode) {
    throw new InvalidPayment("Payment account or Stripe plane mismatch");
  }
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
    await assertEndUserCollector(input, parsed, binding.appId, deps);
  }
  // Only the plane this payment funds may be funded (its own, except an owner's live payment for the
  // sandbox grant); never fall back to the other plane's grant. The tenant was pinned at payment creation.
  return planeTenancyHold(binding, fundedLivemode(parsed.payment), parsed.payment.tenantId);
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
