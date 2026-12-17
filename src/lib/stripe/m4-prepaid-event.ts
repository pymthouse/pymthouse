/**
 * Parse a signed Stripe event into an M4 prepaid payment.
 *
 * Returns null for anything the M4 path does not own (other events, unpaid
 * Checkout, payments pinned to OpenMeter or created before the cutover with
 * no authority): those continue to the legacy handlers. Throws
 * InvalidPayment for an M4-pinned object that can never fund M4 as sent.
 *
 * The amount is what Stripe captured (`amount_received` / `amount_total`),
 * gross of fees, USD only. Checkout and its PaymentIntent share one receipt.
 */
import { InvalidPayment } from "@/lib/clearinghouse/errors";
import {
  CREDIT_AUTHORITY_FIELD,
  M4_METADATA,
  OWNER_PAYER_PREFIX,
} from "@/lib/clearinghouse/prepaid-metadata";
import {
  PLATFORM_STRIPE_ACCOUNT,
  type PrepaidPayment,
  type PrepaidPurpose,
} from "@/lib/clearinghouse/receipts";
import { isLegacyAutoTopUpPaymentIntentMetadata } from "@/lib/stripe/legacy-auto-topup";

/** A payment before its app is resolved from `client_id`. */
export type ParsedPrepaid = {
  payment: Omit<PrepaidPayment, "appId">;
  /** Set for owner-wallet (grant-only) top-ups. */
  ownerUserId: string | null;
  /** The Connect account that sent the event, if any. */
  account: string | null;
  /** Stripe's id for the object the event is about: the Checkout session, or the PaymentIntent. */
  stripePaymentId: string;
};

type Loose = Record<string, unknown>;

const CHECKOUT_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
/** Settlement's invoice payments carry this; an invoice payment must never fund prepaid credit. */
const OPENMETER_INVOICE_KEY = "openmeter_invoice_id";

function asObject(value: unknown): Loose | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Loose) : null;
}

function field(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value) {
    throw new InvalidPayment(`Missing or invalid prepaid metadata: ${name}`);
  }
  return value;
}

function optional(value: unknown, name: string): string | null {
  return value === undefined || value === null || value === "" ? null : field(value, name);
}

function paymentIntentIdOf(object: Loose, isIntent: boolean): string {
  if (isIntent) return field(object.id, "payment_intent");
  const pi = object.payment_intent;
  return field(asObject(pi)?.id ?? pi, "payment_intent");
}

function assertCaptured(event: Loose, object: Loose, isIntent: boolean, paymentIntentId: string, livemode: boolean): number {
  const cents = isIntent ? object.amount_received : object.amount_total;
  if (
    !/^pi_\w+$/.test(paymentIntentId) ||
    paymentIntentId.length > 200 ||
    (isIntent && object.status !== "succeeded") ||
    (!isIntent && !String(object.id).startsWith("cs_")) ||
    event.livemode !== livemode ||
    object.currency !== "usd" ||
    typeof cents !== "number" ||
    !Number.isSafeInteger(cents) ||
    cents <= 0
  ) {
    throw new InvalidPayment("Payment does not confirm a gross USD capture on this plane");
  }
  return cents;
}

const OWNER_PURPOSES: ReadonlySet<unknown> = new Set<PrepaidPurpose>(["developer_grant_funding", "sandbox_grant_funding"]);
const END_USER_PURPOSES: ReadonlySet<unknown> = new Set<PrepaidPurpose>(["end_user_prepaid"]);

function recipientOf(meta: Loose): {
  ownerUserId: string | null;
  payerId: string;
  purpose: PrepaidPurpose;
  actorId: string | null;
  allocationId: string | null;
} {
  const ownerUserId = optional(meta.owner_user_id, "owner_user_id");
  const externalUserId = optional(meta.external_user_id, "external_user_id");
  if (ownerUserId && externalUserId) throw new InvalidPayment("Ambiguous payment recipient");
  const payerId = ownerUserId ? `${OWNER_PAYER_PREFIX}${ownerUserId}` : field(externalUserId, "external_user_id");
  if (payerId !== field(meta[M4_METADATA.payerId], M4_METADATA.payerId)) {
    throw new InvalidPayment("Mismatched payment recipient");
  }
  const purpose = meta[M4_METADATA.purpose];
  if (!(ownerUserId ? OWNER_PURPOSES : END_USER_PURPOSES).has(purpose)) {
    throw new InvalidPayment("Payment purpose does not match its recipient");
  }
  const actorId = optional(meta[M4_METADATA.actorId], M4_METADATA.actorId);
  const allocationId = optional(meta[M4_METADATA.allocationId], M4_METADATA.allocationId);
  if (ownerUserId && (actorId || allocationId)) throw new InvalidPayment("Owner top-ups fund the grant only");
  if (!ownerUserId && (!actorId || !allocationId)) {
    throw new InvalidPayment("End-user top-ups require a pinned allocation");
  }
  return { ownerUserId, payerId, purpose: purpose as PrepaidPurpose, actorId, allocationId };
}

export function parseM4Prepaid(raw: string, livemode: boolean): ParsedPrepaid | null {
  let event: Loose | null;
  try {
    event = asObject(JSON.parse(raw));
  } catch {
    return null;
  }
  const type = typeof event?.type === "string" ? event.type : "";
  const isIntent = type === "payment_intent.succeeded";
  if (!event || (!isIntent && !CHECKOUT_EVENTS.has(type))) return null;
  const object = asObject(asObject(event.data)?.object);
  const meta = asObject(object?.metadata);
  if (!object || !meta) return null;
  if (meta.pymthouse_topup !== "1" && !isLegacyAutoTopUpPaymentIntentMetadata(meta)) return null;
  // Absent (created before the cutover) or "openmeter": the legacy handlers own it.
  if (meta[CREDIT_AUTHORITY_FIELD] !== "m4") return null;
  if (OPENMETER_INVOICE_KEY in meta || OPENMETER_INVOICE_KEY in object) {
    throw new InvalidPayment("An OpenMeter invoice payment cannot fund prepaid credit");
  }
  if (!isIntent && (object.mode !== "payment" || object.payment_status !== "paid")) return null;

  const paymentIntentId = paymentIntentIdOf(object, isIntent);
  const amountUsdMicros = BigInt(assertCaptured(event, object, isIntent, paymentIntentId, livemode)) * 10_000n;
  if (meta.amount_usd_micros !== String(amountUsdMicros)) {
    throw new InvalidPayment("Paid and declared amounts differ");
  }
  const recipient = recipientOf(meta);
  if (recipient.purpose === "sandbox_grant_funding" && !livemode) {
    throw new InvalidPayment("Only a live payment funds a sandbox grant from another plane");
  }
  const account = optional(event.account, "account");

  return {
    ownerUserId: recipient.ownerUserId,
    account,
    stripePaymentId: isIntent ? paymentIntentId : String(object.id),
    payment: {
      livemode,
      stripeAccountId: account ?? PLATFORM_STRIPE_ACCOUNT,
      paymentIntentId,
      clientId: field(meta.client_id, "client_id"),
      payerId: recipient.payerId,
      purpose: recipient.purpose,
      tenantId: field(meta[M4_METADATA.tenantId], M4_METADATA.tenantId),
      actorId: recipient.actorId,
      allocationId: recipient.allocationId,
      amountUsdMicros,
    },
  };
}
