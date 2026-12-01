import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { paymentCreditEvents, paymentWebhookDeliveries, paymentWebhookSubscriptions } from "@/db/schema";
import { eventBody } from "./events";
import { postPaymentWebhook, signNotification, signingRoot, subscriptionSecret } from "./webhook";

export const MAX_ATTEMPTS = 6;

export function retryDelaySeconds(attempt: number) {
  return 30 * 2 ** (attempt - 1);
}

// Reserve an attempt before any network I/O. If a worker dies, a different
// worker can take over when the 60-second lease expires. attempts fences old ACKs.
async function claimPaymentDelivery() {
  return db.transaction(async tx => {
    await tx.execute(sql`UPDATE payment_webhook_deliveries SET state = 'failed'
      WHERE state = 'pending' AND attempts >= ${MAX_ATTEMPTS} AND available_at <= now()`);
    const claimed = await tx.execute<{ event_id: string; attempts: number }>(sql`
      WITH due AS (
        SELECT event_id FROM payment_webhook_deliveries
        WHERE state = 'pending' AND available_at <= now() AND attempts < ${MAX_ATTEMPTS}
        ORDER BY available_at, event_id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE payment_webhook_deliveries d
        SET attempts = attempts + 1, available_at = now() + interval '60 seconds'
        FROM due WHERE d.event_id = due.event_id RETURNING d.event_id, d.attempts`);
    if (!claimed[0]) return null;
    const [delivery] = await tx.select({
      event: paymentCreditEvents,
      subscription: paymentWebhookSubscriptions,
    }).from(paymentCreditEvents).innerJoin(paymentWebhookSubscriptions,
      eq(paymentCreditEvents.appId, paymentWebhookSubscriptions.appId))
      .where(eq(paymentCreditEvents.eventId, claimed[0].event_id));
    return delivery && { ...delivery, attempt: claimed[0].attempts };
  });
}

export async function deliverNextPaymentEvent(post = postPaymentWebhook, root = signingRoot()) {
  const delivery = await claimPaymentDelivery();
  if (!delivery) return false;

  const { event, subscription, attempt } = delivery;
  const body = JSON.stringify(eventBody(event));
  const signature = signNotification(
    subscriptionSecret(root, event.appId, subscription.signingNonce),
    body, Math.floor(Date.now() / 1000),
  );
  const success = await post(subscription.url, body, signature).catch(() => false);
  const state = success ? "delivered" : attempt >= MAX_ATTEMPTS ? "failed" : "pending";
  await db.update(paymentWebhookDeliveries).set({
    state,
    availableAt: sql`now() + make_interval(secs => ${retryDelaySeconds(attempt)})`,
  }).where(and(
    eq(paymentWebhookDeliveries.eventId, event.eventId),
    eq(paymentWebhookDeliveries.attempts, attempt),
    eq(paymentWebhookDeliveries.state, "pending"),
  ));
  return true;
}
