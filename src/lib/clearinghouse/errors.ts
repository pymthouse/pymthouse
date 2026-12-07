/** A signed Stripe object that can never fund M4 as sent (webhook answers 400). */
export class InvalidPayment extends Error {}

/** The PaymentIntent already has a receipt with different funding details. */
export class PaymentConflict extends InvalidPayment {}

/**
 * M4 failed transiently. The receipt is durable in `retry_due` with its
 * backoff, and the worker replays it when it is due.
 */
export class RetryableCreditError extends Error {}
