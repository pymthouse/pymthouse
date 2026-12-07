import assert from "node:assert/strict";
import test from "node:test";

import { InvalidPayment } from "@/lib/clearinghouse/errors";
import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import type { Command } from "@/lib/events/command";
import { CommandPublishError } from "@/lib/events/publish";
import {
  handleClearinghousePrepaidEvent,
  type PrepaidWebhookDeps,
} from "@/lib/stripe/clearinghouse-prepaid-webhook";
import { parseM4Prepaid } from "@/lib/stripe/m4-prepaid-event";
import { ACTOR, creditDeps, fakeM4, memoryReceiptStore } from "@/test-utils/clearinghouse";

const endUserMeta = {
  pymthouse_topup: "1",
  pymthouse_credit_authority: "m4",
  amount_usd_micros: "20000000",
  client_id: "app_public",
  external_user_id: "user_1",
  m4_purpose: "end_user_prepaid",
  m4_payer_id: "user_1",
  m4_tenant_id: ACTOR.tenantId,
  m4_actor_id: ACTOR.actorId,
  m4_allocation_id: ACTOR.allocationId,
};
const ownerMeta = {
  pymthouse_topup: "1",
  pymthouse_credit_authority: "m4",
  amount_usd_micros: "20000000",
  client_id: "app_public",
  owner_user_id: "owner_1",
  m4_purpose: "developer_grant_funding",
  m4_payer_id: "owner:owner_1",
  m4_tenant_id: ACTOR.tenantId,
};
const intent = { id: "pi_one", status: "succeeded", amount_received: 2000, application_fee_amount: 75, currency: "usd" };

function event(type: string, object: Record<string, unknown>, account: string | null = "acct_merchant") {
  return JSON.stringify({ type, livemode: false, ...(account ? { account } : {}), data: { object } });
}
function piEvent(meta: Record<string, unknown>, props: Record<string, unknown> = {}, account?: string | null) {
  return event("payment_intent.succeeded", { ...intent, metadata: meta, ...props }, account);
}
function checkoutEvent(meta: Record<string, unknown>, account?: string | null) {
  return event(
    "checkout.session.completed",
    { id: "cs_one", mode: "payment", payment_status: "paid", currency: "usd", amount_total: 2000, payment_intent: "pi_one", metadata: meta },
    account,
  );
}

// These events are sandbox (livemode false): the sandbox plane funds ACTOR's tenant.
const LIVE_TENANT = "tenant_live";
const binding: AppBalanceBinding = {
  appId: "dev_app_1",
  ownerId: "owner_1",
  authority: "m4",
  m4Tenants: { live: LIVE_TENANT, sandbox: ACTOR.tenantId },
};

function harness(overrides: Partial<PrepaidWebhookDeps> = {}) {
  const store = memoryReceiptStore();
  const m4 = fakeM4(ACTOR);
  const clock = { now: new Date("2026-11-30T12:00:00Z") };
  const published: Command[] = [];
  const deps: PrepaidWebhookDeps = {
    loadBinding: async () => binding,
    ownerDenial: async () => null,
    connectPlane: async (_app, account) => (account === "acct_merchant" ? { livemode: false } : null),
    isBuilderAccountApp: async (appId) => appId === "default_app",
    credit: creditDeps(store, m4.port, clock),
    publish: async (commands) => {
      published.push(...commands);
    },
    ...overrides,
  };
  const post = (rawBody: string, secretKind: "platform" | "connect" = "connect") =>
    handleClearinghousePrepaidEvent({ rawBody, secretKind, livemode: false }, deps);
  return { store, m4, post, published };
}

test("parser accepts only captured USD M4 payments with consistent pinned metadata", () => {
  const parsed = parseM4Prepaid(piEvent(endUserMeta), false);
  assert.equal(parsed?.payment.amountUsdMicros, 20_000_000n, "gross of the application fee");
  assert.equal(parsed?.payment.stripeAccountId, "acct_merchant");
  assert.equal(parsed?.payment.purpose, "end_user_prepaid");
  assert.equal(parseM4Prepaid(event("invoice.paid", { ...intent, metadata: endUserMeta }), false), null);
  assert.throws(() => parseM4Prepaid(piEvent(endUserMeta), true), InvalidPayment);
  for (const props of [
    { metadata: { ...endUserMeta, m4_actor_id: "" } },
    { metadata: { ...endUserMeta, m4_payer_id: "other" } },
    { metadata: { ...endUserMeta, m4_purpose: "developer_grant_funding" } },
    { currency: "eur" },
    { amount_received: 1000 },
    { id: "cs_wrong" },
    { status: "processing" },
  ]) {
    assert.throws(() => parseM4Prepaid(piEvent(endUserMeta, props), false), InvalidPayment);
  }
  // Pinned to OpenMeter, or created before the cutover: legacy handlers own it.
  assert.equal(parseM4Prepaid(piEvent({ ...endUserMeta, pymthouse_credit_authority: "openmeter" }), false), null);
  const { pymthouse_credit_authority: _drop, ...unpinned } = endUserMeta;
  void _drop;
  assert.equal(parseM4Prepaid(piEvent(unpinned), false), null);
  // Checkout and its PaymentIntent are one payment.
  assert.deepEqual(parseM4Prepaid(checkoutEvent(endUserMeta), false), parseM4Prepaid(piEvent(endUserMeta), false));
  const owner = parseM4Prepaid(piEvent(ownerMeta, {}, null), false);
  assert.equal(owner?.payment.stripeAccountId, "platform");
  assert.equal(owner?.payment.actorId, null);
  assert.throws(
    () => parseM4Prepaid(piEvent({ ...ownerMeta, m4_actor_id: "a", m4_allocation_id: "b" }, {}, null), false),
    InvalidPayment,
  );
});

test("an object carrying openmeter_invoice_id is refused on the prepaid path", async () => {
  assert.throws(
    () => parseM4Prepaid(piEvent({ ...endUserMeta, openmeter_invoice_id: "01JINV" }), false),
    InvalidPayment,
  );
  const { post, m4 } = harness();
  const response = await post(piEvent({ ...endUserMeta, openmeter_invoice_id: "01JINV" }));
  assert.equal(response?.status, 400);
  assert.equal(m4.calls.length, 0);
});

test("non-prepaid events fall through to the legacy handlers", async () => {
  const { post } = harness();
  assert.equal(await post(event("account.updated", { id: "acct_1" })), null);
  assert.equal(await post(piEvent({ ...endUserMeta, pymthouse_credit_authority: "openmeter" })), null);
});

test("end-user payment funds grant then allocation and answers 200 credited", async () => {
  const { post, m4 } = harness();
  const response = await post(piEvent(endUserMeta));
  assert.equal(response?.status, 200);
  assert.equal(response?.body.credited, true);
  assert.deepEqual(m4.calls.map((c) => c.op), ["getActor", "fundGrant", "fundAllocation"]);
});

test("a permanent M4 4xx answers 200 with the receipt in needs_operator", async () => {
  const { post, m4, store } = harness();
  m4.next("fundGrant", { kind: "permanent", status: 403, detail: "HTTP 403: not an admin" });
  const response = await post(piEvent(endUserMeta));
  assert.equal(response?.status, 200);
  assert.equal(response?.body.needsOperator, true);
  assert.equal([...store.rows.values()][0].state, "needs_operator");
});

test("a transient M4 failure leaves the receipt in retry_due and hands it to the worker", async () => {
  const { post, m4, store, published } = harness();
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  const response = await post(piEvent(endUserMeta));
  assert.equal(response?.status, 200);
  assert.equal(response?.body.pending, true);
  const [receipt] = [...store.rows.values()];
  assert.equal(receipt.state, "retry_due");
  assert.deepEqual(
    published.map((command) => [command.type, command.subject.paymentIntentId, command.key]),
    [["receipt.advance", receipt.paymentIntentId, `receipt:sbx:acct_merchant:${receipt.paymentIntentId}`]],
  );
});

test("a receipt whose command cannot be published answers 500, so Stripe redelivers", async () => {
  const { post, m4, store } = harness({
    publish: async () => {
      throw new CommandPublishError("the settlement producer answered 503");
    },
  });
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  const response = await post(piEvent(endUserMeta));
  assert.equal(response?.status, 500);
  assert.equal([...store.rows.values()][0].state, "retry_due");
});

test("a finished payment publishes nothing", async () => {
  const { post, published } = harness();
  assert.equal((await post(piEvent(endUserMeta)))?.body.credited, true);
  assert.deepEqual(published, []);
});

test("concurrent Checkout and PaymentIntent deliveries fund once", async () => {
  const { post, m4 } = harness();
  m4.setDelay(5);
  const responses = await Promise.all([post(checkoutEvent(endUserMeta)), post(piEvent(endUserMeta))]);
  for (const response of responses) assert.equal(response?.status, 200);
  assert.equal(m4.calls.filter((c) => c.op === "fundGrant").length, 1);
  assert.equal(m4.calls.filter((c) => c.op === "fundAllocation").length, 1);
  assert.equal(m4.applied.length, 2);
});

test("a redelivery with changed funding details is a 400 conflict and moves no money", async () => {
  const { post, m4 } = harness();
  await post(piEvent(endUserMeta));
  const calls = m4.calls.length;
  const response = await post(piEvent({ ...endUserMeta, m4_allocation_id: "alloc_other" }));
  assert.equal(response?.status, 400);
  assert.equal(response?.body.error, "prepaid_payment_conflict");
  assert.equal(m4.calls.length, calls);
});

test("end-user payments must be Connect-signed from the app's account on this plane", async () => {
  const { post, m4 } = harness();
  assert.equal((await post(piEvent(endUserMeta), "platform"))?.status, 400);
  assert.equal((await post(piEvent(endUserMeta, {}, "acct_other")))?.status, 400);
  assert.equal((await post(piEvent(endUserMeta, {}, null)))?.status, 400);
  // A platform-collected payment is a builder's, for the platform default app only.
  assert.equal((await post(piEvent(endUserMeta, {}, null), "platform"))?.status, 400);
  assert.equal(m4.calls.length, 0);
});

test("a builder's payment to PymtHouse funds their account in the platform default app", async () => {
  const { post, m4, store } = harness({ loadBinding: async () => ({ ...binding, appId: "default_app" }) });
  const response = await post(piEvent(endUserMeta, {}, null), "platform");
  assert.equal(response?.status, 200);
  assert.equal(response?.body.credited, true);
  assert.deepEqual(m4.calls.map((c) => c.op), ["getActor", "fundGrant", "fundAllocation"]);
  const [receipt] = [...store.rows.values()];
  assert.equal(receipt.stripeAccountId, "platform");
  assert.equal(receipt.appId, "default_app");
  // The default app has no Connected Account: a Connect-signed payment for it is refused.
  const other = harness({ loadBinding: async () => ({ ...binding, appId: "default_app" }) });
  assert.equal((await other.post(piEvent(endUserMeta, {}, "acct_other")))?.status, 400);
  assert.equal(other.m4.calls.length, 0);
});

test("owner top-up funds the grant only", async () => {
  const { post, m4 } = harness();
  const response = await post(piEvent(ownerMeta, {}, null), "platform");
  assert.equal(response?.status, 200);
  assert.equal(response?.body.credited, true);
  assert.deepEqual(m4.calls.map((c) => c.op), ["fundGrant"]);
  assert.equal(m4.calls[0].ref, "owner-grant:v1:sbx:platform:pi_one");
});

test("owner tenancy denial records a held receipt and answers 200 held", async () => {
  const { post, m4, store } = harness({ ownerDenial: async () => "client_not_owned_by_owner" });
  const response = await post(piEvent(ownerMeta, {}, null), "platform");
  assert.equal(response?.status, 200);
  assert.equal(response?.body.held, true);
  assert.equal(response?.body.reason, "client_not_owned_by_owner");
  const [row] = store.rows.values();
  assert.equal(row.state, "held");
  assert.equal(m4.calls.length, 0);
});

test("a payment pinned to a tenant the app was rebound from is held", async () => {
  const { post, m4 } = harness({
    loadBinding: async () => ({ ...binding, m4Tenants: { live: LIVE_TENANT, sandbox: "tenant_new" } }),
  });
  const response = await post(piEvent(endUserMeta));
  assert.equal(response?.body.held, true);
  assert.equal(m4.calls.length, 0);
});

test("an ownership lookup failure answers 500 so Stripe retries", async () => {
  const { post } = harness({
    ownerDenial: async () => {
      throw new Error("db down");
    },
  });
  assert.equal((await post(piEvent(ownerMeta, {}, null), "platform"))?.status, 500);
});

test("a sandbox payment never funds the live grant", async () => {
  // Pinned (or forged) to the live tenant: held, no M4 call.
  const { post, m4, store } = harness();
  const response = await post(piEvent({ ...endUserMeta, m4_tenant_id: LIVE_TENANT }));
  assert.equal(response?.status, 200);
  assert.equal(response?.body.held, true);
  assert.equal(response?.body.reason, "tenant_rebound");
  assert.equal(m4.calls.length, 0);
  assert.equal([...store.rows.values()][0].state, "held");
});

test("a sandbox owner top-up with no sandbox tenant is held, not routed to the live grant", async () => {
  const { post, m4, store } = harness({
    loadBinding: async () => ({ ...binding, m4Tenants: { live: LIVE_TENANT, sandbox: null } }),
  });
  for (const tenant of [ACTOR.tenantId, LIVE_TENANT]) {
    const response = await post(
      piEvent({ ...ownerMeta, m4_tenant_id: tenant }, { id: `pi_${tenant}` }, null),
      "platform",
    );
    assert.equal(response?.status, 200);
    assert.equal(response?.body.held, true);
    assert.equal(response?.body.reason, "tenant_unbound_for_plane");
  }
  assert.equal(m4.calls.length, 0);
  assert.deepEqual([...store.rows.values()].map((r) => r.state), ["held", "held"]);
});

test("a payment for an app deleted since checkout is held with no app, not dropped", async () => {
  for (const [label, body, secretKind] of [
    ["late Checkout", checkoutEvent(endUserMeta), "connect"],
    ["off-session auto-top-up", piEvent(endUserMeta), "connect"],
    ["owner top-up", piEvent(ownerMeta, {}, null), "platform"],
  ] as const) {
    const { post, m4, store } = harness({ loadBinding: async () => null });
    const response = await post(body, secretKind);
    assert.equal(response?.status, 200, label);
    assert.equal(response?.body.held, true, label);
    assert.equal(response?.body.reason, "app_deleted", label);
    assert.equal(m4.calls.length, 0, `${label} moved money`);
    const [receipt] = [...store.rows.values()];
    assert.equal(receipt?.state, "held", label);
    assert.equal(receipt?.appId, null, label);
  }
});

test("an owner's live payment for the sandbox grant funds the sandbox tenant, and nothing else", async () => {
  const sandboxFunding = { ...ownerMeta, m4_purpose: "sandbox_grant_funding" };
  const live = (raw: string) => raw.replace('"livemode":false', '"livemode":true');
  const h = harness({ connectPlane: async () => null });
  const deps: PrepaidWebhookDeps = {
    loadBinding: async () => binding,
    ownerDenial: async () => null,
    connectPlane: async () => null,
    isBuilderAccountApp: async () => false,
    credit: creditDeps(h.store, h.m4.port, { now: new Date("2026-11-30T12:00:00Z") }),
    publish: async () => {},
  };
  const postLive = (meta: Record<string, unknown>, id: string) =>
    handleClearinghousePrepaidEvent({ rawBody: live(piEvent(meta, { id }, null)), secretKind: "platform", livemode: true }, deps);

  const funded = await postLive(sandboxFunding, "pi_sandbox");
  assert.equal(funded?.body.credited, true);
  assert.deepEqual(
    h.m4.calls.map((c) => [c.op, c.tenantId, c.ref]),
    [["fundGrant", ACTOR.tenantId, "owner-grant:v1:live:platform:pi_sandbox"]],
  );
  const toLive = await postLive({ ...sandboxFunding, m4_tenant_id: LIVE_TENANT }, "pi_forged");
  assert.equal(toLive?.body.held, true, "never the live grant");
  assert.equal(h.m4.calls.length, 1);

  const sandbox = harness();
  const refused = await sandbox.post(piEvent(sandboxFunding, {}, null), "platform");
  assert.equal(refused?.status, 400, "a test payment cannot claim to fund across planes");
  assert.equal(sandbox.m4.calls.length, 0);
  assert.throws(
    () => parseM4Prepaid(live(piEvent({ ...endUserMeta, m4_purpose: "sandbox_grant_funding" })), true),
    InvalidPayment,
  );
});
