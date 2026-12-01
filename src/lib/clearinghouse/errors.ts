/** A signed Stripe object that can never fund M4 as sent (webhook answers 400). */
export class InvalidPayment extends Error {}

/** The PaymentIntent already has a receipt with different funding details. */
export class PaymentConflict extends InvalidPayment {}

/**
 * M4 or the database failed transiently. The receipt is durable in
 * `retry_due`; the webhook answers 500 so Stripe redelivers, and reconcile
 * replays it on its own schedule either way.
 */
export class RetryableCreditError extends Error {}
