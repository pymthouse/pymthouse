/**
 * Signed Stripe deliveries through the real webhook entry point, default
 * collaborators and Postgres; only M4 is faked (global fetch).
 */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { handleStripeWebhookPost } from "@/app/webhooks/stripe/handle-post";
import { db } from "@/db/index";
import { appBillingConfig, clearinghousePaymentRoutes, clearinghousePrepaidReceipts } from "@/db/schema";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { drizzlePaymentRoutes } from "@/lib/clearinghouse/payment-routes";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

const connectSecret = "whsec_connect_" + randomUUID();
const platformSecret = "whsec_platform_" + randomUUID();

function signedPost(body: Record<string, unknown>, secret: string) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");
  return handleStripeWebhookPost(
    new Request("http://localhost/webhooks/stripe/sandbox", {
      method: "POST",
      body: raw,
      headers: { "stripe-signature": `t=${ts},v1=${mac}` },
    }),
    () => [
      { kind: "connect", secret: connectSecret },
      { kind: "platform", secret: platformSecret },
    ],
    false,
  );
}

test("signed M4 prepaid deliveries fund through the webhook and Postgres", async (t) => {
  const app = await seedDeveloperAppWithClient({ name: `M4 webhook ${randomUUID().slice(0, 8)}` });
  const appId = app.clientId;
  const tenant = `tenant_${randomUUID()}`;
  const account = `acct_${randomUUID().replaceAll("-", "")}`;
  t.after(async () => {
    await db.delete(clearinghousePrepaidReceipts).where(eq(clearinghousePrepaidReceipts.appId, appId));
    await db.delete(clearinghousePaymentRoutes).where(eq(clearinghousePaymentRoutes.appId, appId));
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, appId));
    await cleanupTestApp(app);
  });
  await db.insert(appBillingConfig).values({
    id: randomUUID(),
    clientId: appId,
    billingMode: "merchant",
    stripeLivemode: false,
    stripeConnectedAccountId: account,
  });
  // The webhook endpoint here is sandbox; the live plane funds a different tenant.
  const liveTenant = `tenant_live_${randomUUID()}`;
  await setAppBalanceBinding(appId, { sandbox: tenant, live: liveTenant, authority: "m4" });
  await drizzlePaymentRoutes.upsert({
    appId,
    payerId: "user_1",
    livemode: false,
    tenantId: tenant,
    actorId: "actor_1",
    allocationId: `alloc_${randomUUID()}`,
  });
  const route = await drizzlePaymentRoutes.find(appId, "user_1", false);
  assert.ok(route?.allocationId);

  // Staging's setting: a sandbox payment funds the grant, then the allocation.
  Object.assign(process.env, {
    M4_PRIVATE_URL: "http://m4-private.invalid",
    M4_ADMIN_TOKEN: "admin",
    CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS: "1",
  });
  t.after(() => {
    delete process.env.CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS;
  });
  const moves: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.hostname, "m4-private.invalid");
    const actor = {
      tenant_id: tenant,
      actor_id: "actor_1",
      allocation_id: route.allocationId,
      status: "active",
      currency: "USD",
    };
    if (init.method === "GET") return Response.json(actor);
    moves.push(`${url.pathname} ${JSON.parse(String(init.body)).operation_ref}`);
    return url.pathname.endsWith("/grant/top-up") ? new Response(null, { status: 204 }) : Response.json(actor);
  });

  const pi = `pi_${randomUUID().replaceAll("-", "")}`;
  const endUserMeta = {
    pymthouse_topup: "1",
    pymthouse_credit_authority: "m4",
    amount_usd_micros: "20000000",
    client_id: appId,
    external_user_id: "user_1",
    m4_purpose: "end_user_prepaid",
    m4_payer_id: "user_1",
    m4_tenant_id: tenant,
    m4_actor_id: "actor_1",
    m4_allocation_id: route.allocationId,
  };
  const intent = (id: string, metadata: Record<string, unknown>, acct?: string) => ({
    type: "payment_intent.succeeded",
    livemode: false,
    ...(acct ? { account: acct } : {}),
    data: { object: { id, status: "succeeded", amount_received: 2000, currency: "usd", metadata } },
  });

  // A foreign Connected Account cannot fund this app.
  assert.equal((await signedPost(intent(pi, endUserMeta, "acct_other"), connectSecret)).status, 400);
  assert.equal(moves.length, 0);

  const funded = await signedPost(intent(pi, endUserMeta, account), connectSecret);
  assert.equal(funded.status, 200);
  assert.equal((await funded.json()).credited, true);
  assert.deepEqual(moves, [
    `/v1/clearinghouse/tenants/${tenant}/grant/top-up prepaid-grant:v1:sbx:${account}:${pi}`,
    `/v1/clearinghouse/tenants/${tenant}/actors/actor_1/allocation/top-up prepaid-alloc:v1:sbx:${account}:${pi}`,
  ]);
  const [receipt] = await db
    .select()
    .from(clearinghousePrepaidReceipts)
    .where(and(eq(clearinghousePrepaidReceipts.paymentIntentId, pi), eq(clearinghousePrepaidReceipts.stripeAccountId, account)));
  assert.equal(receipt.state, "completed");

  // Platform-signed owner top-up: grant only.
  const ownerPi = `pi_${randomUUID().replaceAll("-", "")}`;
  const ownerMeta = {
    pymthouse_topup: "1",
    pymthouse_credit_authority: "m4",
    amount_usd_micros: "20000000",
    client_id: appId,
    owner_user_id: app.userId,
    m4_purpose: "developer_grant_funding",
    m4_payer_id: `owner:${app.userId}`,
    m4_tenant_id: tenant,
  };
  const owner = await signedPost(intent(ownerPi, ownerMeta), platformSecret);
  assert.equal(owner.status, 200);
  assert.equal((await owner.json()).credited, true);
  assert.equal(moves.length, 3);
  assert.equal(moves[2], `/v1/clearinghouse/tenants/${tenant}/grant/top-up owner-grant:v1:sbx:platform:${ownerPi}`);

  // An owner who does not own the client is held, not funded.
  const strangerPi = `pi_${randomUUID().replaceAll("-", "")}`;
  const stranger = await signedPost(
    intent(strangerPi, { ...ownerMeta, owner_user_id: "someone_else", m4_payer_id: "owner:someone_else" }),
    platformSecret,
  );
  assert.equal(stranger.status, 200);
  assert.equal((await stranger.json()).held, true);
  assert.equal(moves.length, 3);

  // A sandbox payment pinned to the live tenant never funds the live grant.
  const crossPi = `pi_${randomUUID().replaceAll("-", "")}`;
  const cross = await signedPost(intent(crossPi, { ...ownerMeta, m4_tenant_id: liveTenant }), platformSecret);
  assert.equal(cross.status, 200);
  assert.equal((await cross.json()).held, true);
  assert.equal(moves.length, 3);
  assert.ok(!moves.some((m) => m.includes(liveTenant)));
});
