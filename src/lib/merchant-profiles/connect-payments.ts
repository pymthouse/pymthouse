/**
 * Which connected account, and which Stripe mode, took each Connect payment.
 *
 * An app has one link per Stripe mode. Relinking in the same mode replaces it,
 * so a payment that arrives late on the account linked before could not be
 * matched from the links alone. The record is written when the payment is
 * created, keyed by the id Stripe gave it, so it cannot be claimed by another
 * payment the account makes later.
 *
 * Only settlement reads it. Charging, restoring a card and reaching the account
 * still need the current owner's active account (`getAppMerchantAccount`).
 */
import { eq } from "drizzle-orm";
import { db } from "@/db/index";
import { stripeConnectPayments } from "@/db/schema";
import { resolveMerchantConnectAccountPlane } from "@/lib/merchant-profiles/account";

/** A Connect payment as it was created. */
export type ConnectPayment = {
  /** Stripe's id for the payment: a Checkout session (`cs_…`) or PaymentIntent (`pi_…`). */
  paymentId: string;
  /** `developer_apps.id` of the app that took it. */
  appId: string;
  accountId: string;
  livemode: boolean;
};

/** Record the account and mode a payment was just created on. Idempotent. */
export async function recordConnectPayment(payment: ConnectPayment): Promise<void> {
  await db
    .insert(stripeConnectPayments)
    .values({
      stripePaymentId: payment.paymentId.trim(),
      appId: payment.appId.trim(),
      stripeConnectedAccountId: payment.accountId.trim(),
      livemode: payment.livemode,
    })
    .onConflictDoNothing();
}

/** The payment as recorded, or null when it was created before records were kept. Settlement only. */
export async function getConnectPayment(
  paymentId: string,
): Promise<ConnectPayment | null> {
  const id = paymentId.trim();
  if (!id) {
    return null;
  }
  const [row] = await db
    .select()
    .from(stripeConnectPayments)
    .where(eq(stripeConnectPayments.stripePaymentId, id))
    .limit(1);
  if (!row) {
    return null;
  }
  return {
    paymentId: row.stripePaymentId,
    appId: row.appId,
    accountId: row.stripeConnectedAccountId,
    livemode: row.livemode,
  };
}

/** Whether a recorded payment was taken by `accountId` for `appId`. */
export function connectPaymentTakenBy(
  payment: ConnectPayment,
  appId: string,
  accountId: string,
): boolean {
  return payment.appId === appId.trim() && payment.accountId === accountId.trim();
}

/**
 * The Stripe mode a Connect payment settles in for `appId`, or null when
 * `accountId` did not take it for this app. A recorded payment answers from its
 * record alone; one created before records were kept is matched against the
 * app's links, as before.
 */
export async function resolveConnectPaymentPlane(
  appId: string,
  accountId: string,
  paymentId: string,
): Promise<{ livemode: boolean } | null> {
  const recorded = await getConnectPayment(paymentId);
  if (!recorded) {
    return resolveMerchantConnectAccountPlane(appId, accountId);
  }
  return connectPaymentTakenBy(recorded, appId, accountId)
    ? { livemode: recorded.livemode }
    : null;
}
