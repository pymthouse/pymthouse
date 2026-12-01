import { and, asc, eq, gt, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { paymentCreditEvents, paymentWebhookSubscriptions } from "@/db/schema";

type EventRow = typeof paymentCreditEvents.$inferSelect;

export function eventBody(row: EventRow) {
  return {
    type: "payment.credited" as const,
    eventId: row.eventId,
    appId: row.appId,
    tenantId: row.grantId,
    grantId: row.grantId,
    allocationId: row.allocationId,
    endUserId: row.endUserId,
    amountUsdMicros: row.amountUsdMicros.toString(),
    currency: row.currency,
    sourcePaymentId: row.sourcePaymentId,
    livemode: row.livemode,
    createdAt: row.createdAt.toISOString(),
    sequence: row.sequence.toString(),
  };
}

export function parseEventPage(params: URLSearchParams) {
  const after = params.get("after") ?? "0";
  const limit = params.get("limit") ?? "50";
  if (!/^(0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > 9223372036854775807n ||
      !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100) return null;
  return { after: BigInt(after), limit: Number(limit) };
}

export async function listPaymentEvents(appId: string, page: { after: bigint; limit: number }) {
  const rows = await db.select().from(paymentCreditEvents)
    .where(and(eq(paymentCreditEvents.appId, appId), gt(paymentCreditEvents.sequence, page.after)))
    .orderBy(asc(paymentCreditEvents.sequence)).limit(page.limit + 1);
  const events = rows.slice(0, page.limit).map(eventBody);
  return {
    events,
    nextCursor: events.at(-1)?.sequence ?? page.after.toString(),
    hasMore: rows.length > page.limit,
  };
}

export async function subscribeToPaymentEvents(appId: string, url: string) {
  const [sub] = await db.insert(paymentWebhookSubscriptions).values({ appId, url })
    .onConflictDoUpdate({
      target: paymentWebhookSubscriptions.appId,
      set: {
        url,
        signingNonce: sql`CASE WHEN ${paymentWebhookSubscriptions.url} = excluded.url
          THEN ${paymentWebhookSubscriptions.signingNonce} ELSE excluded.signing_nonce END`,
      },
    })
    .returning();
  return sub;
}

export async function unsubscribeFromPaymentEvents(appId: string) {
  await db.delete(paymentWebhookSubscriptions).where(eq(paymentWebhookSubscriptions.appId, appId));
}
