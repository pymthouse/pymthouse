import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { users, oidcClients, developerApps, appBillingConfig, appStripeConnectAccounts,
  clearinghousePaymentRoutes as routes, clearinghousePrepaidReceipts as receipts } from "@/db/schema";
import { handleStripeWebhookPost } from "@/app/webhooks/stripe/handle-post";
import { InvalidPayment, prepaidMetadata } from "./m4-payment";
import { parseM4Prepaid } from "./m4-prepaid-event";

const meta = {
  pymthouse_topup: "1", pymthouse_credit_authority: "m4", amount_usd_micros: "20000000",
  external_user_id: "user", client_id: "app_public", m4_end_user_id: "user",
  m4_grant_id: "grant", m4_actor_id: "actor", m4_allocation_id: "allocation",
};
const object = { id: "pi_one", status: "succeeded", amount_received: 2000, application_fee_amount: 75, currency: "usd", metadata: meta };
function event(type: string, data: Record<string, unknown>) {
  return JSON.stringify({ type, livemode: false, account: "acct_fixture", data: { object: data } });
}

test("only funded USD prepaid events with complete matching payment metadata are accepted", () => {
  const intent = (props: Partial<typeof object> = {}) => event("payment_intent.succeeded", { ...object, ...props });
  assert.equal(parseM4Prepaid(intent(), false)?.payment.amountUsdMicros, 20_000_000n);
  assert.equal(parseM4Prepaid(event("invoice.paid", object), false), null);
  assert.throws(() => parseM4Prepaid(intent(), true), InvalidPayment);
  for (const props of [
    { metadata: { ...meta, m4_actor_id: "" } }, { metadata: { ...meta, m4_end_user_id: "other" } },
    { currency: "eur" }, { amount_received: 1000 }, { id: "cs_wrong" }, { status: "processing" },
  ]) assert.throws(() => parseM4Prepaid(intent(props), false), InvalidPayment);
  assert.equal(parseM4Prepaid(intent({ metadata: { ...meta, pymthouse_credit_authority: "openmeter" } }), false), null);
  const checkout = { ...object, id: "cs_one", payment_intent: object.id, mode: "payment", payment_status: "paid", amount_total: 2000 };
  assert.deepEqual(parseM4Prepaid(event("checkout.session.completed", checkout), false), parseM4Prepaid(intent(), false));
  assert.equal(parseM4Prepaid(event("checkout.session.completed", { ...checkout, payment_status: "unpaid" }), false), null);
  assert.throws(() => parseM4Prepaid(event("checkout.session.completed", { ...checkout, payment_intent: null }), false), InvalidPayment);
});

test("signed Checkout and PI deliveries share durable grant and conditional allocation checkpoints", {
  skip: !process.env.M4_BRIDGE_TEST_DATABASE_URL && "set M4_BRIDGE_TEST_DATABASE_URL to a disposable migrated database",
}, async (t) => {
  process.env.DATABASE_URL = process.env.M4_BRIDGE_TEST_DATABASE_URL;
  const id = randomUUID();
  const route = { appId: id, clientId: "app_" + id, endUserId: "user", livemode: false,
    grantId: "grant_" + id, actorId: "actor", allocationId: "allocation_" + id };
  await db.insert(users).values({ id, oauthSubject: id, oauthProvider: "bootstrap" });
  await db.insert(oidcClients).values({ id, clientId: route.clientId, displayName: id, redirectUris: "[]" });
  await db.insert(developerApps).values({ id, ownerId: id, name: id, oidcClientId: id });
  const sandboxAccount = "acct_sandbox_" + id;
  const liveAccount = "acct_live_" + id;
  await db.insert(appBillingConfig).values({ id, clientId: route.appId, billingMode: "merchant",
    stripeLivemode: false, stripeConnectedAccountId: sandboxAccount });
  await db.insert(appStripeConnectAccounts).values({ id, clientId: route.appId, livemode: true,
    stripeConnectedAccountId: liveAccount });
  await db.insert(routes).values(route);
  t.after(async () => {
    await db.delete(receipts).where(eq(receipts.appId, id));
    await db.delete(routes).where(eq(routes.appId, id));
    await db.delete(appStripeConnectAccounts).where(eq(appStripeConnectAccounts.clientId, id));
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, id));
    await db.delete(developerApps).where(eq(developerApps.id, id));
    await db.delete(oidcClients).where(eq(oidcClients.id, id));
    await db.delete(users).where(eq(users.id, id));
  });
  const adminToken = randomUUID(), tenantToken = randomUUID(), webhookSecret = randomUUID(), platformSecret = randomUUID();
  Object.assign(process.env, { PYMTHOUSE_PAYMENT_BRIDGE: "m4", M4_PUBLIC_URL: "http://public.invalid",
    M4_PRIVATE_URL: "http://private.invalid", M4_ADMIN_TOKEN: adminToken, M4_TENANT_TOKENS: JSON.stringify({ [route.grantId]: tenantToken }) });
  const actor = { tenant_id: route.grantId, grant_id: route.grantId, actor_id: route.actorId,
    allocation_id: route.allocationId, currency: "USD", status: "active" };
  const publicPath = "/v1/clearinghouse/actors/{actor_id}/allocation";
  let conditional = false, loseAnswer = true;
  const moves = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const req = new URL(url);
    const auth = new Headers(init.headers).get("authorization");
    assert.equal(auth, "Bearer " + (req.hostname === "private.invalid" ? adminToken : tenantToken));
    if (req.pathname === "/openapi.json") {
      return Response.json({ paths: { [publicPath + "/top-up"]: { post: { requestBody: { content: { "application/json": {
        schema: { $ref: "#/components/schemas/Funding" },
      } } } } } }, components: { schemas: { Funding: { properties: conditional ? { expected_allocation_id: {} } : {} } } } });
    }
    if (init.method === "GET") return Response.json(actor);
    const body = JSON.parse(String(init.body));
    const grant = req.hostname === "private.invalid";
    assert.equal(req.pathname, grant ? "/v1/clearinghouse/tenants/" + route.grantId + "/grant/top-up" :
      publicPath.replace("{actor_id}", route.actorId) + "/top-up");
    assert.deepEqual(body.amount, { currency: "USD", amount: "20.000000" });
    if (!grant) assert.equal(body.expected_allocation_id, route.allocationId);
    const key = req.pathname + "/" + body.operation_ref;
    if (moves.has(key)) assert.equal(moves.get(key), JSON.stringify(body));
    moves.set(key, JSON.stringify(body));
    if (!grant && loseAnswer) { loseAnswer = false; return new Response(null, { status: 503 }); }
    return grant ? new Response(null, { status: 204 }) : Response.json(actor);
  });
  const pi = "pi_" + id.replaceAll("-", "");
  const metadata = { ...meta, client_id: route.clientId, ...await prepaidMetadata(route) };
  const checkout = event("checkout.session.completed", { id: "cs_fixture", mode: "payment", payment_status: "paid",
    currency: "usd", amount_total: 2000, payment_intent: pi, metadata });
  const post = async (body: string, account = sandboxAccount, secret = webhookSecret) => {
    body = JSON.stringify({ ...JSON.parse(body), account });
    const ts = Math.floor(Date.now() / 1000);
    const mac = createHmac("sha256", secret).update(ts + "." + body).digest("hex");
    return handleStripeWebhookPost(new Request("http://localhost/webhooks/stripe/sandbox", { method: "POST", body,
      headers: { "stripe-signature": "t=" + ts + ",v1=" + mac } }),
    () => [{ kind: "connect", secret: webhookSecret }, { kind: "platform", secret: platformSecret }], false);
  };
  assert.equal((await post(checkout)).status, 500); // unpatched M4, before moving money
  assert.equal((await post(checkout, sandboxAccount, platformSecret)).status, 400);
  assert.equal((await post(checkout, liveAccount)).status, 400); // valid account for a different plane
  assert.equal((await post(checkout, "acct_other")).status, 400);
  assert.equal(moves.size, 0);
  conditional = true;
  assert.equal((await post(checkout)).status, 500); // allocation write succeeded, response lost
  const getReceipt = async () => (await db.select().from(receipts).where(eq(receipts.sourcePaymentId, pi)))[0];
  assert.ok((await getReceipt()).grantCreditedAt);
  assert.equal((await getReceipt()).creditedAt, null);
  // A delayed sandbox payment still belongs to its account after the app switches to live.
  await db.update(appBillingConfig).set({ stripeLivemode: true, stripeConnectedAccountId: liveAccount }).where(eq(appBillingConfig.id, id));
  await db.update(appStripeConnectAccounts).set({ livemode: false, stripeConnectedAccountId: sandboxAccount }).where(eq(appStripeConnectAccounts.id, id));
  process.env.PYMTHOUSE_PAYMENT_BRIDGE = "openmeter"; // the original capture still belongs to M4
  const intent = event("payment_intent.succeeded", { ...object, id: pi, metadata });
  const concurrent = await Promise.all([post(intent), post(checkout)]);
  for (const response of concurrent) assert.equal((await response.json()).credited, true);
  assert.ok((await getReceipt()).creditedAt);
  assert.equal(moves.size, 2);
  assert.equal((await post(event("payment_intent.succeeded", { ...object, id: pi, metadata: { ...metadata, m4_allocation_id: "other" } }))).status, 400);
  assert.equal(moves.size, 2);
});
