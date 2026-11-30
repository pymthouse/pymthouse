import { InvalidPayment, m4PaymentsEnabled, type PrepaidPayment } from "./m4-payment";
import { isLegacyAutoTopUpPaymentIntentMetadata } from "./legacy-auto-topup";

export type VerifiedPrepaidEvent = {
  payment: PrepaidPayment;
  owner: boolean;
};

function stringField(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value) {
    throw new InvalidPayment("Missing or invalid prepaid payment metadata");
  }
  return value;
}

/** Called only after signature verification. Null lets unrelated or legacy events continue. */
export function parseM4Prepaid(raw: string, livemode: boolean): VerifiedPrepaidEvent | null {
  const event = JSON.parse(raw);
  const isIntent = event?.type === "payment_intent.succeeded";
  const isCheckout = ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event?.type);
  if (!isIntent && !isCheckout) return null;
  const object = event.data?.object;
  const meta = object?.metadata;
  if (!meta || (meta.pymthouse_topup !== "1" && !isLegacyAutoTopUpPaymentIntentMetadata(meta))) return null;
  if (meta.pymthouse_credit_authority === "openmeter") return null;
  if (!meta.pymthouse_credit_authority && !m4PaymentsEnabled()) return null;
  if (isCheckout && (object.mode !== "payment" || object.payment_status !== "paid")) return null;
  if (meta.pymthouse_credit_authority !== "m4") throw new InvalidPayment("Missing prepaid authority");
  const pi = object.payment_intent;
  const sourcePaymentId = stringField(isIntent ? object.id : (typeof pi === "object" ? pi?.id : pi));
  const cents = isIntent ? object.amount_received : object.amount_total;
  if (!/^pi_[A-Za-z0-9_]+$/.test(sourcePaymentId) || sourcePaymentId.length > 200 ||
      (isIntent && object.status !== "succeeded") || (isCheckout && !String(object.id).startsWith("cs_")) ||
      event.livemode !== livemode || object.currency !== "usd" || !Number.isSafeInteger(cents) || cents <= 0) {
    throw new InvalidPayment("Payment does not confirm a gross USD capture on this plane");
  }
  const amountUsdMicros = BigInt(cents) * 10_000n;
  if (meta.amount_usd_micros !== String(amountUsdMicros)) throw new InvalidPayment("Paid and declared amounts differ");
  const owner = typeof meta.owner_user_id === "string" && !!meta.owner_user_id;
  if (owner && meta.external_user_id) throw new InvalidPayment("Ambiguous payment recipient");
  const endUserId = owner ? "owner:" + stringField(meta.owner_user_id) : stringField(meta.external_user_id);
  if (endUserId !== stringField(meta.m4_end_user_id)) throw new InvalidPayment("Mismatched payment recipient");
  return { owner, payment: {
    sourcePaymentId, amountUsdMicros, livemode, endUserId,
    clientId: stringField(meta.client_id),
    grantId: stringField(meta.m4_grant_id), actorId: stringField(meta.m4_actor_id),
    allocationId: stringField(meta.m4_allocation_id),
  } };
}
