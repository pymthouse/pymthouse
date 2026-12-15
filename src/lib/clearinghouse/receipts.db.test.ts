import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appClearinghouseTenants,
  clearinghousePaymentRoutes,
  clearinghousePrepaidReceipts,
  developerApps,
} from "@/db/schema";
import { loadAppBalanceBinding, setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { drizzlePaymentRoutes, PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import { creditPrepaidPayment, defaultCreditDeps } from "@/lib/clearinghouse/prepaid-credit";
import { drizzleReceiptStore, fenceOf, receiptKey } from "@/lib/clearinghouse/receipts";
import { receiptAdvance } from "@/lib/events/command";
import { commandHandlerDeps, handleCommand } from "@/lib/events/handlers";
import { test } from "@/test-utils/db-guard";
import { ACTOR, endUserPayment, fakeM4 } from "@/test-utils/clearinghouse";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { AppHasUnsettledPrepaidPayments, AppHoldsClearinghouseTenant } from "@/lib/clearinghouse/app-deletion";
import { deleteDeveloperAppAndRelatedData } from "@/lib/delete-developer-app";

async function seededM4App(t: { after: (fn: () => Promise<void>) => void }) {
  const app = await seedDeveloperAppWithClient({ name: `Clearinghouse ${randomUUID().slice(0, 8)}` });
  t.after(async () => {
    await db.delete(clearinghousePrepaidReceipts).where(eq(clearinghousePrepaidReceipts.appId, app.clientId));
    await db.delete(clearinghousePaymentRoutes).where(eq(clearinghousePaymentRoutes.appId, app.clientId));
    await cleanupTestApp(app);
  });
  return app;
}

test("an app takes the m4 authority before any tenant, and a plane bound for one app is that app's alone", async (t) => {
  const app = await seedDeveloperAppWithClient({ name: `Owner tenant ${randomUUID().slice(0, 8)}` });
  const sibling = await seedDeveloperAppWithClient({ name: `Sibling ${randomUUID().slice(0, 8)}` });
  // A second app of the same owner; each fixture keeps its own user so each cleans up alone.
  const ownedBy = (ownerId: string) =>
    db.update(developerApps).set({ ownerId }).where(eq(developerApps.id, sibling.clientId));
  await ownedBy(app.userId);
  t.after(async () => {
    await ownedBy(sibling.userId);
    await cleanupTestApp(sibling);
    await cleanupTestApp(app);
  });
  const m4 = await setAppBalanceBinding(app.clientId, { authority: "m4" });
  assert.deepEqual(m4.m4Tenants, { live: null, sandbox: null });

  const bound = await setAppBalanceBinding(app.clientId, { sandbox: ACTOR.tenantId });
  assert.deepEqual(
    { authority: bound.authority, tenants: bound.m4Tenants, appId: bound.appId },
    { authority: "m4", tenants: { live: null, sandbox: ACTOR.tenantId }, appId: app.clientId },
  );
  // Each app has its own tenant: the owner's other app is not bound, and cannot take this one.
  assert.deepEqual((await loadAppBalanceBinding(sibling.clientId))?.m4Tenants, { live: null, sandbox: null });
  await assert.rejects(setAppBalanceBinding(sibling.clientId, { sandbox: ACTOR.tenantId }));
  // One tenant funds one app's plane: the live plane cannot take the sandbox tenant.
  await assert.rejects(setAppBalanceBinding(app.clientId, { live: ACTOR.tenantId }));
  // A change that fails part-way changes nothing: the live plane is not left bound.
  await assert.rejects(
    setAppBalanceBinding(app.clientId, { live: "tenant_fresh", sandbox: "tenant_fresh", authority: "openmeter" }),
  );
  const unchanged = await loadAppBalanceBinding(app.clientId);
  assert.deepEqual(
    { tenants: unchanged?.m4Tenants, authority: unchanged?.authority },
    { tenants: { live: null, sandbox: ACTOR.tenantId }, authority: "m4" },
  );

  await setAppBalanceBinding(app.clientId, { sandbox: null });
  assert.deepEqual((await loadAppBalanceBinding(app.clientId))?.m4Tenants, { live: null, sandbox: null });
  assert.equal((await loadAppBalanceBinding(app.clientId))?.authority, "m4");
});

test("route repository upserts per payer and plane and enforces route shapes", async (t) => {
  const app = await seededM4App(t);
  const route = { appId: app.clientId, payerId: "user_1", livemode: true, tenantId: "t", actorId: "a", allocationId: "x" };
  await drizzlePaymentRoutes.upsert(route);
  await drizzlePaymentRoutes.upsert({ ...route, allocationId: "y" });
  assert.equal((await drizzlePaymentRoutes.find(app.clientId, "user_1", true))?.allocationId, "y");
  assert.equal(await drizzlePaymentRoutes.find(app.clientId, "user_1", false), null);
  await assert.rejects(
    drizzlePaymentRoutes.upsert({ ...route, payerId: "user_2", allocationId: "y" }),
    (err) => err instanceof PaymentRouteError && err.code === "allocation_in_use",
  );
  // End users need an allocation; owners take none.
  await assert.rejects(drizzlePaymentRoutes.upsert({ ...route, payerId: "user_3", actorId: null, allocationId: null }));
  await assert.rejects(drizzlePaymentRoutes.upsert({ ...route, payerId: "owner:o", allocationId: "z" }));
  await drizzlePaymentRoutes.upsert({ ...route, payerId: "owner:o", actorId: null, allocationId: null });
});

test("route adoption writes only where the payer has no current route, and answers the winner", async (t) => {
  const app = await seededM4App(t);
  const [t1, t2] = [`tenant_${randomUUID()}`, `tenant_${randomUUID()}`];
  await setAppBalanceBinding(app.clientId, { sandbox: t1 });
  const route = { appId: app.clientId, payerId: "user_1", livemode: false, tenantId: t1, actorId: "a", allocationId: "auto" };
  // No route yet: adopted
  assert.equal((await drizzlePaymentRoutes.adopt(route))?.allocationId, "auto");
  // A current route (the plane's tenant, with an allocation) is kept and answered
  await drizzlePaymentRoutes.upsert({ ...route, allocationId: "backend" });
  assert.equal((await drizzlePaymentRoutes.adopt({ ...route, allocationId: "auto2" }))?.allocationId, "backend");
  assert.equal((await drizzlePaymentRoutes.find(app.clientId, "user_1", false))?.allocationId, "backend");
  // An allocation that already routes another payer is refused, as it is for upsert
  await assert.rejects(
    drizzlePaymentRoutes.adopt({ ...route, payerId: "user_2", allocationId: "backend" }),
    (err) => err instanceof PaymentRouteError && err.code === "allocation_in_use",
  );
  // Once the owner is rebound, the route in the old tenant is stale: replaced
  await setAppBalanceBinding(app.clientId, { sandbox: t2 });
  const moved = await drizzlePaymentRoutes.adopt({ ...route, tenantId: t2, allocationId: "auto3" });
  assert.deepEqual([moved?.tenantId, moved?.allocationId], [t2, "auto3"]);
});

test("route adoption in a tenant the plane was rebound from writes nothing over the new tenant's route", async (t) => {
  const app = await seededM4App(t);
  const [t1, t2] = [`tenant_${randomUUID()}`, `tenant_${randomUUID()}`];
  await setAppBalanceBinding(app.clientId, { sandbox: t2 });
  const backend = { appId: app.clientId, payerId: "user_1", livemode: false, tenantId: t2, actorId: "a", allocationId: "backend" };
  await drizzlePaymentRoutes.upsert(backend);
  assert.equal(await drizzlePaymentRoutes.adopt({ ...backend, tenantId: t1, allocationId: "auto" }), null);
  assert.equal(await drizzlePaymentRoutes.adopt({ ...backend, payerId: "user_2", tenantId: t1, allocationId: "auto" }), null);
  assert.equal((await drizzlePaymentRoutes.find(app.clientId, "user_1", false))?.allocationId, "backend");
  assert.equal(await drizzlePaymentRoutes.find(app.clientId, "user_2", false), null);
});

test("route adoption waits for a rebind in flight and then writes nothing in the old tenant", async (t) => {
  const app = await seededM4App(t);
  const [t1, t2] = [`tenant_${randomUUID()}`, `tenant_${randomUUID()}`];
  await setAppBalanceBinding(app.clientId, { sandbox: t1 });
  const route = { appId: app.clientId, payerId: "user_1", livemode: false, tenantId: t1, actorId: "a", allocationId: "auto" };

  let commit!: () => void;
  const committing = new Promise<void>((resolve) => (commit = resolve));
  let updated!: () => void;
  const rebindUpdated = new Promise<void>((resolve) => (updated = resolve));
  const rebind = db.transaction(async (tx) => {
    await tx
      .update(appClearinghouseTenants)
      .set({ tenantId: t2 })
      .where(and(eq(appClearinghouseTenants.appId, app.clientId), eq(appClearinghouseTenants.livemode, false)));
    updated();
    await committing;
  });
  await rebindUpdated;
  // The binding row is the rebind's until it commits; adoption must wait on it.
  const adopting = drizzlePaymentRoutes.adopt(route);
  try {
    for (let waited = 0; ; waited += 20) {
      const [{ blocked }] = await db.execute<{ blocked: number }>(sql`
        select count(*)::int as blocked from pg_stat_activity
        where wait_event_type = 'Lock' and query ilike '%app_clearinghouse_tenants%for share%'`);
      if (blocked > 0) break;
      assert.ok(waited < 5000, "adoption never waited on the rebind");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    // Released on failure too, so the fixture cleanup is not left waiting on the rebind.
    commit();
    await rebind;
  }
  assert.equal(await adopting, null);
  assert.equal(await drizzlePaymentRoutes.find(app.clientId, "user_1", false), null);
});

test("saga on Postgres: crash after the grant leg, then the worker completes with no second grant", async (t) => {
  const app = await seededM4App(t);
  await setAppBalanceBinding(app.clientId, { sandbox: ACTOR.tenantId, authority: "m4" });
  const payment = endUserPayment({ appId: app.clientId, paymentIntentId: `pi_${randomUUID().replaceAll("-", "")}` });
  const m4 = fakeM4(ACTOR);
  const clock = { now: new Date() };
  const deps = {
    store: drizzleReceiptStore,
    m4: m4.port,
    now: () => new Date(clock.now),
    tenancyHold: defaultCreditDeps.tenancyHold,
    testPaymentsFundGrants: () => true,
  };
  m4.next("fundAllocation", () => {
    throw new Error("process died");
  });
  await assert.rejects(creditPrepaidPayment(payment, deps), /process died/);
  const stranded = await drizzleReceiptStore.get(receiptKey(payment));
  assert.equal(stranded?.state, "grant_applied");
  assert.equal(stranded?.amountUsdMicros, payment.amountUsdMicros);

  // A concurrent delivery while the lease is held moves no money.
  assert.equal((await creditPrepaidPayment(payment, deps)).status, "in_progress");

  // The worker waits out the dead lease, then finishes the allocation leg.
  const handler = commandHandlerDeps(deps);
  assert.deepEqual(await handleCommand(receiptAdvance(payment), handler), { status: "later", at: stranded?.leaseExpiresAt });
  clock.now = new Date(clock.now.getTime() + 6 * 60_000);
  assert.deepEqual(await handleCommand(receiptAdvance(payment), handler), { status: "done" });
  const done = await drizzleReceiptStore.get(receiptKey(payment));
  assert.equal(done?.state, "completed");
  assert.ok(done?.completedAt);
  assert.equal(m4.calls.filter((c) => c.op === "fundGrant").length, 1);
  // A repeated command moves nothing, and the receipt is no longer listed as active.
  assert.deepEqual(await handleCommand(receiptAdvance(payment), handler), { status: "done" });
  assert.equal(m4.calls.filter((c) => c.op === "fundAllocation").length, 2);
  const active = await drizzleReceiptStore.listActive(10_000);
  assert.ok(!active.some((r) => r.paymentIntentId === payment.paymentIntentId));
});

test("insert-on-conflict keeps the first receipt for a PaymentIntent", async (t) => {
  const app = await seededM4App(t);
  const payment = endUserPayment({ appId: app.clientId, paymentIntentId: `pi_${randomUUID().replaceAll("-", "")}` });
  const now = new Date();
  const first = await drizzleReceiptStore.open(payment, { state: "received", lastError: null, nextAttemptAt: now, now });
  const second = await drizzleReceiptStore.open(
    { ...payment, allocationId: "alloc_other" },
    { state: "held", lastError: "x", nextAttemptAt: null, now },
  );
  assert.equal(second.allocationId, first.allocationId);
  assert.equal(second.state, "received");
  // Two concurrent claims: exactly one wins the lease.
  const claims = await Promise.all([
    drizzleReceiptStore.claim(receiptKey(payment), now, new Date(now.getTime() + 60_000)),
    drizzleReceiptStore.claim(receiptKey(payment), now, new Date(now.getTime() + 60_000)),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test("deleting an app removes its routes and keeps its receipts, and is refused while a payment is unsettled or it has a grant", async (t) => {
  const app = await seededM4App(t);
  await setAppBalanceBinding(app.clientId, { sandbox: ACTOR.tenantId, authority: "m4" });
  await drizzlePaymentRoutes.upsert({
    appId: app.clientId,
    payerId: "user_1",
    livemode: false,
    tenantId: ACTOR.tenantId,
    actorId: ACTOR.actorId,
    allocationId: ACTOR.allocationId,
  });
  const payment = endUserPayment({ appId: app.clientId, paymentIntentId: `pi_${randomUUID().replaceAll("-", "")}` });
  const now = new Date();
  await drizzleReceiptStore.open(payment, { state: "held", lastError: "tenant_rebound", nextAttemptAt: null, now });

  await assert.rejects(deleteDeveloperAppAndRelatedData(app.clientId, null), AppHasUnsettledPrepaidPayments);
  assert.ok(await loadAppBalanceBinding(app.clientId), "a refused deletion changes nothing");

  await db
    .update(clearinghousePrepaidReceipts)
    .set({ state: "completed", completedAt: now })
    .where(eq(clearinghousePrepaidReceipts.appId, app.clientId));
  // The app's tenant is its grant: deletion waits until an operator has closed and unbound it.
  await assert.rejects(deleteDeveloperAppAndRelatedData(app.clientId, null), AppHoldsClearinghouseTenant);
  await setAppBalanceBinding(app.clientId, { sandbox: null });
  await deleteDeveloperAppAndRelatedData(app.clientId, null);
  assert.equal(await loadAppBalanceBinding(app.clientId), null);
  const kept = await drizzleReceiptStore.get(receiptKey(payment));
  assert.equal(kept?.state, "completed", "a deleted app's receipts stay as payment history");
  assert.equal(kept?.appId, null);
  t.after(async () => {
    await db.delete(clearinghousePrepaidReceipts).where(eq(clearinghousePrepaidReceipts.paymentIntentId, payment.paymentIntentId));
  });

  // A payment that arrives after the app is gone is recorded with no app.
  const late = endUserPayment({ appId: null, paymentIntentId: `pi_${randomUUID().replaceAll("-", "")}` });
  t.after(async () => {
    await db.delete(clearinghousePrepaidReceipts).where(eq(clearinghousePrepaidReceipts.paymentIntentId, late.paymentIntentId));
  });
  const held = await drizzleReceiptStore.open(late, { state: "held", lastError: "app_deleted", nextAttemptAt: null, now });
  assert.equal(held.appId, null);
  const leftovers = await db
    .select()
    .from(clearinghousePaymentRoutes)
    .where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  assert.equal(leftovers.length, 0);
});

test("a transition on Postgres is fenced by the lease it was made under", async (t) => {
  const app = await seededM4App(t);
  const payment = endUserPayment({ appId: app.clientId, paymentIntentId: `pi_${randomUUID().replaceAll("-", "")}` });
  const now = new Date();
  await drizzleReceiptStore.open(payment, { state: "received", lastError: null, nextAttemptAt: now, now });
  const first = await drizzleReceiptStore.claim(receiptKey(payment), now, new Date(now.getTime() + 1_000));
  assert.ok(first);
  const later = new Date(now.getTime() + 5_000);
  const second = await drizzleReceiptStore.claim(receiptKey(payment), later, new Date(later.getTime() + 120_000));
  assert.ok(second, "an expired lease can be taken over");

  const patch = { state: "retry_due" as const, attempts: 1, leaseExpiresAt: null };
  assert.equal(await drizzleReceiptStore.transition(receiptKey(payment), fenceOf(first), patch, later), null);
  const moved = await drizzleReceiptStore.transition(receiptKey(payment), fenceOf(second), patch, later);
  assert.equal(moved?.state, "retry_due");
});

