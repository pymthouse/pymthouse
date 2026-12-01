import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { test } from "@/test-utils/db-guard";
import { basicAuthHeader, cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { db } from "@/db/index";
import { paymentWebhookDeliveries } from "@/db/schema";
import { ensureM2mBackendClient, removeM2mBackendClient, rotateClientSecret } from "@/lib/oidc/clients";
import { GET } from "@/app/api/v1/apps/[id]/billing/payment-events/route";
import { DELETE, PUT } from "@/app/api/v1/apps/[id]/billing/payment-webhook/route";
import { verifyPaymentWebhook } from "../../../docs/examples/verify-payment-webhook.mjs";
import { listPaymentEvents, subscribeToPaymentEvents } from "./events";
import { deliverNextPaymentEvent, MAX_ATTEMPTS, retryDelaySeconds } from "./delivery";
import { subscriptionSecret } from "./webhook";

async function seedApp(t: TestContext) {
  const app = await seedDeveloperAppWithClient();
  const m2m = await ensureM2mBackendClient({ appInternalId: app.clientId, appDisplayName: app.clientId });
  assert.ok(m2m);
  const secret = await rotateClientSecret(m2m.clientId);
  assert.ok(secret);
  t.after(async () => {
    await removeM2mBackendClient(app.clientId);
    await cleanupTestApp(app);
  });
  return { ...app, auth: basicAuthHeader(m2m.clientId, secret) };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function receipt(tx: Tx, app: string, source: string, credited: boolean) {
  await tx.execute(sql`INSERT INTO clearinghouse_prepaid_receipts
    (source_payment_id, app_id, grant_id, allocation_id, end_user_id, amount_usd_micros,
     currency, livemode, grant_credited_at, credited_at)
    VALUES (${source}, ${app}, 'grant', 'alloc', 'person', 20000000, 'USD', false, now(),
      CASE WHEN ${credited}::boolean THEN now() ELSE NULL END)`);
}

async function withReceipts(run: (tx: Tx) => Promise<void>) {
  // Connection-local source models the other prototype without touching a real bridge's receipts.
  await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL search_path TO pg_temp, public`);
    await tx.execute(sql`CREATE TEMP TABLE clearinghouse_prepaid_receipts (
      source_payment_id text PRIMARY KEY, app_id text, grant_id text, allocation_id text,
      end_user_id text, amount_usd_micros bigint, currency text, livemode boolean,
      grant_credited_at timestamptz, credited_at timestamptz
    ) ON COMMIT DROP`);
    await run(tx);
  });
}

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const catchUp = (clientId: string, auth: string, query = "") =>
  GET(new Request("https://builder.example/events" + query, { headers: { authorization: auth } }), context(clientId));

test("confirmed receipts backfill and replay once, tenant M2M catch-up pages in commit order", async t => {
  const a = await seedApp(t);
  const b = await seedApp(t);
  const first = "pi_" + randomUUID();
  const second = "pi_" + randomUUID();
  await withReceipts(async tx => {
    await receipt(tx, a.clientId, first, true);
    await tx.execute(sql`SELECT attach_payment_credit_notifications()`);
    await receipt(tx, b.clientId, "pi_" + randomUUID(), true);
    await receipt(tx, a.clientId, second, false);
    await receipt(tx, a.clientId, "pi_" + randomUUID(), false); // grant only
    await tx.execute(sql`UPDATE clearinghouse_prepaid_receipts SET credited_at = now() WHERE source_payment_id = ${second}`);
    await tx.execute(sql`UPDATE clearinghouse_prepaid_receipts SET credited_at = credited_at WHERE source_payment_id = ${first}`);
    await tx.execute(sql`SELECT attach_payment_credit_notifications()`);
  });
  assert.equal((await catchUp(a.clientId, b.auth)).status, 404);
  assert.equal((await catchUp(a.clientId, basicAuthHeader(a.clientId, a.clientSecret))).status, 404);
  assert.equal((await catchUp(a.clientId, a.auth, "?after=bad")).status, 400);
  const response = await catchUp(a.clientId, a.auth, "?limit=1");
  assert.equal(response.status, 200);
  const page1 = await response.json();
  assert.equal(page1.events.length, 1);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.events[0].amountUsdMicros, "20000000");
  assert.equal(page1.events[0].sourcePaymentId, first);
  const page2 = await (await catchUp(a.clientId, a.auth, "?after=" + page1.nextCursor)).json();
  assert.deepEqual(page2.events.map((e: { sourcePaymentId: string }) => e.sourcePaymentId), [second]);
  assert.equal(page2.hasMore, false);
  assert.ok(BigInt(page2.nextCursor) > BigInt(page1.nextCursor));
  assert.equal((await (await catchUp(a.clientId, a.auth)).json()).events[0].eventId, page1.events[0].eventId);
  assert.equal((await (await catchUp(b.clientId, b.auth)).json()).events.length, 1);
});

test("subscription belongs to the confidential client, signing keys rotate on URL change", async t => {
  const a = await seedApp(t);
  const b = await seedApp(t);
  const oldSigningKey = process.env.PAYMENT_NOTIFICATION_SIGNING_KEY;
  process.env.PAYMENT_NOTIFICATION_SIGNING_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (oldSigningKey === undefined) delete process.env.PAYMENT_NOTIFICATION_SIGNING_KEY;
    else process.env.PAYMENT_NOTIFICATION_SIGNING_KEY = oldSigningKey;
  });
  const setUrl = (auth: string, url: string) => PUT(new Request("https://builder.example/register", {
    method: "PUT", headers: { authorization: auth }, body: JSON.stringify({ url }),
  }), context(a.clientId));
  assert.equal((await setUrl(b.auth, "https://9.9.9.9/hook")).status, 404);
  assert.equal((await setUrl(a.auth, "https://127.0.0.1/hook")).status, 400);
  // Public IP literal registration validates syntax/address locally; sends no request.
  const response = await setUrl(a.auth, "https://9.9.9.9/hook");
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.ok(first.signingSecret);
  assert.equal((await (await setUrl(a.auth, first.url)).json()).signingSecret, first.signingSecret);
  assert.notEqual((await (await setUrl(a.auth, "https://9.9.9.9/new")).json()).signingSecret, first.signingSecret);
  assert.equal((await DELETE(new Request("https://builder.example/register", {
    method: "DELETE", headers: { authorization: a.auth },
  }), context(a.clientId))).status, 204);
});

test("leased retries keep the same signed event ID, exhaust after six attempts, and retain catch-up", async t => {
  const a = await seedApp(t);
  const sub = await subscribeToPaymentEvents(a.clientId, "https://receiver.example/hook");
  const root = randomBytes(32);
  const secret = subscriptionSecret(root, sub.appId, sub.signingNonce);
  await withReceipts(async tx => {
    await tx.execute(sql`SELECT attach_payment_credit_notifications()`);
    await receipt(tx, a.clientId, "pi_" + randomUUID(), true);
  });
  const [event] = (await listPaymentEvents(a.clientId, { after: 0n, limit: 10 })).events;
  const seen = new Set<string>();
  const fail = async (url: string, body: string, signature: string) => {
    assert.equal(url, sub.url);
    assert.ok(verifyPaymentWebhook(Buffer.from(body), signature, secret));
    assert.deepEqual(JSON.parse(body), event);
    seen.add(JSON.parse(body).eventId);
    return false;
  };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    assert.equal(await deliverNextPaymentEvent(fail, root), true);
    assert.equal(await deliverNextPaymentEvent(fail, root), false); // backoff
    const [row] = await db.select().from(paymentWebhookDeliveries).where(eq(paymentWebhookDeliveries.eventId, event.eventId));
    assert.equal(row.attempts, attempt);
    if (attempt === MAX_ATTEMPTS) {
      assert.equal(row.state, "failed");
    } else {
      assert.equal(row.state, "pending");
      const drift = row.availableAt.getTime() - Date.now() - 1000 * retryDelaySeconds(attempt);
      assert.ok(Math.abs(drift) < 5000);
      await db.update(paymentWebhookDeliveries).set({ availableAt: sql`now()` })
        .where(eq(paymentWebhookDeliveries.eventId, event.eventId));
    }
  }
  assert.equal(seen.size, 1);
  assert.deepEqual((await listPaymentEvents(a.clientId, { after: 0n, limit: 1 })).events, [event]);
});

test("a reclaimed delivery keeps its event ID and ignores an older worker's late acknowledgement", async t => {
  const app = await seedApp(t);
  await subscribeToPaymentEvents(app.clientId, "https://receiver.example/hook");
  await withReceipts(async tx => {
    await tx.execute(sql`SELECT attach_payment_credit_notifications()`);
    await receipt(tx, app.clientId, "pi_" + randomUUID(), true);
  });
  const [event] = (await listPaymentEvents(app.clientId, { after: 0n, limit: 1 })).events;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<boolean>();
  const deliveredIds: string[] = [];
  const root = randomBytes(32);
  const slowWorker = deliverNextPaymentEvent(async (_url, body) => {
    deliveredIds.push(JSON.parse(body).eventId);
    started.resolve();
    return finish.promise;
  }, root);
  try {
    await started.promise;
    assert.equal(await deliverNextPaymentEvent(async () => true, root), false);
    await db.update(paymentWebhookDeliveries).set({ availableAt: sql`now()` })
      .where(eq(paymentWebhookDeliveries.eventId, event.eventId));
    assert.equal(await deliverNextPaymentEvent(async (_url, body) => {
      deliveredIds.push(JSON.parse(body).eventId);
      return true;
    }, root), true);
  } finally {
    finish.resolve(false);
    await slowWorker;
  }
  assert.deepEqual(deliveredIds, [event.eventId, event.eventId]);
  const [row] = await db.select().from(paymentWebhookDeliveries).where(eq(paymentWebhookDeliveries.eventId, event.eventId));
  assert.equal(row.attempts, 2);
  assert.equal(row.state, "delivered");
});
