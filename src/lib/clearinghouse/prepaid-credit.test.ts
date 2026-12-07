import assert from "node:assert/strict";
import test from "node:test";

import { PaymentConflict, RetryableCreditError } from "@/lib/clearinghouse/errors";
import {
  advanceReceipt,
  defaultCreditDeps,
  allocationOperationRef,
  creditPrepaidPayment,
  grantOperationRef,
  holdPrepaidPayment,
  retryDelayMs,
} from "@/lib/clearinghouse/prepaid-credit";
import { reconcilePrepaidReceipts } from "@/lib/clearinghouse/reconcile";
import {
  ACTOR,
  creditDeps,
  endUserPayment,
  fakeM4,
  memoryReceiptStore,
  ownerPayment,
  receiptKey,
} from "@/test-utils/clearinghouse";

function setup() {
  const store = memoryReceiptStore();
  const m4 = fakeM4(ACTOR);
  const clock = { now: new Date("2026-11-30T12:00:00Z") };
  return { store, m4, clock, deps: creditDeps(store, m4.port, clock) };
}

test("owner top-up funds the grant only, with an owner-grant ref", async () => {
  const { m4, deps } = setup();
  const outcome = await creditPrepaidPayment(ownerPayment(), deps);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(m4.calls.map((c) => c.op), ["fundGrant"]);
  assert.equal(m4.calls[0].ref, "owner-grant:v1:sbx:platform:pi_123");
  assert.ok(outcome.receipt.grantAppliedAt);
  assert.ok(outcome.receipt.completedAt);
});

test("end-user top-up verifies the allocation, then funds grant and allocation with distinct refs", async () => {
  const { m4, deps } = setup();
  const outcome = await creditPrepaidPayment(endUserPayment(), deps);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(m4.calls.map((c) => c.op), ["getActor", "fundGrant", "fundAllocation"]);
  const [grantRef, allocRef] = [m4.calls[1].ref, m4.calls[2].ref];
  assert.equal(grantRef, "prepaid-grant:v1:sbx:acct_merchant:pi_123");
  assert.equal(allocRef, "prepaid-alloc:v1:sbx:acct_merchant:pi_123");
  assert.notEqual(grantRef, allocRef);
  assert.equal(m4.applied.length, 2);
});

test("a permanent M4 refusal parks the receipt in needs_operator", async () => {
  const { m4, deps, store } = setup();
  m4.next("fundAllocation", { kind: "permanent", status: 422, detail: "HTTP 422: extra field" });
  const outcome = await creditPrepaidPayment(endUserPayment(), deps);
  assert.equal(outcome.status, "needs_operator");
  const row = await store.get(receiptKey(endUserPayment()));
  assert.equal(row?.state, "needs_operator");
  assert.equal(row?.attempts, 1);
  assert.match(row?.lastError ?? "", /422/);
  assert.equal(row?.nextAttemptAt, null);
  assert.ok(row?.grantAppliedAt, "the grant leg stays recorded");
});

test("an M4 conflict parks the receipt in needs_operator", async () => {
  const { m4, deps } = setup();
  m4.next("fundGrant", { kind: "conflict", detail: "HTTP 409: operation_conflict" });
  const outcome = await creditPrepaidPayment(ownerPayment(), deps);
  assert.equal(outcome.status, "needs_operator");
  assert.match(outcome.receipt.lastError ?? "", /^conflict:/);
});

test("a revoked or replaced allocation refuses before any money moves", async () => {
  for (const actor of [{ ...ACTOR, status: "revoked" }, { ...ACTOR, allocationId: "alloc_new" }]) {
    const { m4, deps } = setup();
    m4.next("getActor", { kind: "applied", value: actor });
    const outcome = await creditPrepaidPayment(endUserPayment(), deps);
    assert.equal(outcome.status, "needs_operator");
    assert.deepEqual(m4.calls.map((c) => c.op), ["getActor"]);
  }
});

test("a transient failure schedules retry_due with backoff and throws retryable", async () => {
  const { m4, deps, store, clock } = setup();
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(endUserPayment(), deps), RetryableCreditError);
  const row = await store.get(receiptKey(endUserPayment()));
  assert.equal(row?.state, "retry_due");
  assert.equal(row?.attempts, 1);
  assert.equal(row?.leaseExpiresAt, null);
  assert.equal(row?.nextAttemptAt?.getTime(), clock.now.getTime() + 60_000);
});

test("backoff doubles from one minute and caps at six hours", () => {
  assert.deepEqual([1, 2, 3, 4].map(retryDelayMs), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(retryDelayMs(50), 6 * 60 * 60_000);
});

test("a crash after the grant leg is finished by reconcile with the same refs and no second grant", async () => {
  const { m4, deps, store, clock } = setup();
  const payment = endUserPayment();
  // The process dies after M4 applied the grant, before the allocation leg answered.
  m4.next("fundAllocation", () => {
    throw new Error("process died");
  });
  await assert.rejects(creditPrepaidPayment(payment, deps), /process died/);
  const stranded = await store.get(receiptKey(payment));
  assert.equal(stranded?.state, "grant_applied");
  assert.ok(stranded?.leaseExpiresAt, "the dead worker's lease is still held");

  // Within the grace period and the lease, reconcile leaves it alone.
  assert.equal((await reconcilePrepaidReceipts({}, deps)).leased, 0);
  clock.now = new Date(clock.now.getTime() + 6 * 60_000);
  const summary = await reconcilePrepaidReceipts({}, deps);
  assert.equal(summary.leased, 1);
  assert.equal(summary.completed, 1);
  assert.equal(m4.calls.filter((c) => c.op === "fundGrant").length, 1, "no second grant call");
  const allocs = m4.calls.filter((c) => c.op === "fundAllocation");
  assert.equal(allocs.length, 2);
  assert.equal(allocs[0].ref, allocs[1].ref);
  assert.equal(allocs[1].ref, allocationOperationRef(payment));
  assert.equal((await store.get(receiptKey(payment)))?.state, "completed");
});

test("a lost grant reply replays the same grant ref until M4 confirms", async () => {
  const { m4, deps, store, clock } = setup();
  const payment = ownerPayment();
  m4.next("fundGrant", { kind: "transient", detail: "timeout" });
  await assert.rejects(creditPrepaidPayment(payment, deps), RetryableCreditError);
  clock.now = new Date(clock.now.getTime() + 61_000);
  const summary = await reconcilePrepaidReceipts({}, deps);
  assert.equal(summary.completed, 1);
  assert.deepEqual(
    m4.calls.map((c) => c.ref),
    [grantOperationRef(payment), grantOperationRef(payment)],
  );
  assert.equal((await store.get(receiptKey(payment)))?.attempts, 1);
});

test("reconcile counts transient failures as retry_due and respects the batch limit", async () => {
  const { m4, deps, clock } = setup();
  for (const id of ["pi_a", "pi_b", "pi_c"]) {
    m4.next("fundGrant", { kind: "transient", detail: "down" });
    await assert.rejects(creditPrepaidPayment(ownerPayment({ paymentIntentId: id }), deps), RetryableCreditError);
  }
  clock.now = new Date(clock.now.getTime() + 61_000);
  m4.next("fundGrant", { kind: "transient", detail: "still down" });
  const summary = await reconcilePrepaidReceipts({ limit: 2 }, deps);
  assert.deepEqual(
    { leased: summary.leased, completed: summary.completed, retryDue: summary.retryDue },
    { leased: 2, completed: 1, retryDue: 1 },
  );
});

test("redelivery of a completed payment moves no money", async () => {
  const { m4, deps } = setup();
  await creditPrepaidPayment(endUserPayment(), deps);
  const again = await creditPrepaidPayment(endUserPayment(), deps);
  assert.equal(again.status, "completed");
  assert.equal(m4.calls.length, 3);
});

test("a replay with different funding details is a conflict and moves no money", async () => {
  const { m4, deps } = setup();
  await creditPrepaidPayment(endUserPayment(), deps);
  await assert.rejects(
    creditPrepaidPayment(endUserPayment({ allocationId: "alloc_other" }), deps),
    PaymentConflict,
  );
  await assert.rejects(creditPrepaidPayment(endUserPayment({ amountUsdMicros: 1n }), deps), PaymentConflict);
  assert.equal(m4.calls.length, 3);
});

test("a held payment is recorded and never funded, even if redelivered", async () => {
  const { m4, deps, clock } = setup();
  const held = await holdPrepaidPayment(ownerPayment(), "client_not_owned_by_owner", deps);
  assert.equal(held.status, "held");
  assert.equal(held.receipt.lastError, "client_not_owned_by_owner");
  assert.equal((await creditPrepaidPayment(ownerPayment(), deps)).status, "held");
  clock.now = new Date(clock.now.getTime() + 24 * 60 * 60_000);
  assert.equal((await reconcilePrepaidReceipts({}, deps)).leased, 0);
  assert.equal(m4.calls.length, 0);
});

test("advanceReceipt leaves terminal receipts alone", async () => {
  const { m4, deps } = setup();
  const done = await creditPrepaidPayment(ownerPayment(), deps);
  assert.equal((await advanceReceipt(done.receipt, deps)).status, "completed");
  assert.equal(m4.calls.length, 1);
});

test("a plane rebound before the grant leg holds the receipt instead of funding the pinned tenant", async () => {
  const { m4, store, clock } = setup();
  let hold: string | null = null;
  const deps = creditDeps(store, m4.port, clock, async () => hold);
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(endUserPayment(), deps), RetryableCreditError);

  // An admin rebinds the plane; Stripe never redelivers. Reconcile must not fund.
  hold = "tenant_rebound";
  clock.now = new Date(clock.now.getTime() + 2 * 60_000);
  const summary = await reconcilePrepaidReceipts({}, deps);
  assert.equal(summary.leased, 1);
  assert.equal(summary.held, 1, "a held receipt is reported as needing a person, not as in progress");
  assert.equal(summary.inProgress, 0);
  const row = await store.get(receiptKey(endUserPayment()));
  assert.equal(row?.state, "held");
  assert.equal(row?.lastError, "tenant_rebound");
  assert.equal(row?.nextAttemptAt, null);
  assert.equal(m4.applied.length, 0);
});

test("a later delivery that fails tenancy holds a receipt no money has moved for", async () => {
  const { m4, deps, store, clock } = setup();
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(ownerPayment(), deps), RetryableCreditError);

  const outcome = await holdPrepaidPayment(ownerPayment(), "client_not_owned_by_owner", deps);
  assert.equal(outcome.status, "held");
  clock.now = new Date(clock.now.getTime() + 24 * 60 * 60_000);
  assert.equal((await reconcilePrepaidReceipts({}, deps)).leased, 0);
  assert.equal((await store.get(receiptKey(ownerPayment())))?.lastError, "client_not_owned_by_owner");
  assert.equal(m4.applied.length, 0);
});

test("a tenancy failure after the grant leg lets the allocation leg finish", async () => {
  const { m4, deps, store } = setup();
  m4.next("fundAllocation", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(endUserPayment(), deps), RetryableCreditError);

  const outcome = await holdPrepaidPayment(endUserPayment(), "tenant_rebound", deps);
  assert.equal(outcome.status, "in_progress");
  assert.equal((await store.get(receiptKey(endUserPayment())))?.state, "retry_due");
});

test("a worker whose lease was taken over cannot overwrite the new holder's progress", async () => {
  const { m4, deps, store, clock } = setup();
  const key = receiptKey(ownerPayment());
  // While the first worker waits on M4, its lease runs out and another worker
  // takes the receipt over.
  m4.next("fundGrant", async () => {
    clock.now = new Date(clock.now.getTime() + 3 * 60_000);
    const taken = await store.claim(key, clock.now, new Date(clock.now.getTime() + 2 * 60_000));
    assert.ok(taken, "the expired lease can be claimed");
    return { kind: "applied", value: undefined };
  });
  const stale = await creditPrepaidPayment(ownerPayment(), deps);
  assert.equal(stale.status, "in_progress", "the stale worker's transition is refused");
  const row = await store.get(key);
  assert.equal(row?.state, "received");
  assert.equal(row?.leaseExpiresAt?.getTime(), clock.now.getTime() + 2 * 60_000, "the new lease is intact");
});

test("reconcile leases each receipt just before processing it", async () => {
  const { m4, deps, store, clock } = setup();
  const payments = ["pi_a", "pi_b", "pi_c"].map((id) => ownerPayment({ paymentIntentId: id }));
  for (const payment of payments) {
    m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
    await assert.rejects(creditPrepaidPayment(payment, deps), RetryableCreditError);
  }
  clock.now = new Date(clock.now.getTime() + 60 * 60_000);
  for (const payment of payments) {
    // Each M4 call takes 90s, longer than half a lease.
    m4.next("fundGrant", async () => {
      const row = await store.get(receiptKey(payment));
      assert.ok(row?.leaseExpiresAt && row.leaseExpiresAt > clock.now, `${payment.paymentIntentId} is processed under a live lease`);
      clock.now = new Date(clock.now.getTime() + 90_000);
      return { kind: "applied", value: undefined };
    });
  }
  const summary = await reconcilePrepaidReceipts({ limit: 3 }, deps);
  assert.equal(summary.leased, 3);
  assert.equal(summary.completed, 3);
});

test("the fake M4 ledger conflicts when one ref is reused for a different command", async () => {
  const m4 = fakeM4(ACTOR);
  assert.equal((await m4.port.fundGrant("tenant_1", 1n, "ref_shared")).kind, "applied");
  const reused = await m4.port.fundAllocation("tenant_1", "actor_1", "alloc_1", 1n, "ref_shared");
  assert.equal(reused.kind, "conflict");
});

test("a receipt with no app is held as app_deleted before any money moves", async () => {
  // The production tenancy check answers without a lookup when the app is gone.
  const receipt = await memoryReceiptStore().open(endUserPayment({ appId: null }), {
    state: "received",
    lastError: null,
    nextAttemptAt: null,
    now: new Date(),
  });
  assert.equal(await defaultCreditDeps.tenancyHold(receipt), "app_deleted");
});

function sandboxSetup(unallocatedUsdMicros: bigint) {
  const store = memoryReceiptStore();
  const m4 = fakeM4(ACTOR, {
    grant: {
      tenantId: ACTOR.tenantId,
      status: "active",
      totalUsdMicros: 100_000_000n,
      unallocatedUsdMicros,
      spentUsdMicros: 0n,
      allocatedUnspentUsdMicros: 0n,
    },
  });
  const clock = { now: new Date("2026-11-30T12:00:00Z") };
  return { store, m4, clock, deps: creditDeps(store, m4.port, clock, async () => null, false) };
}

test("where test payments fund no grant, a sandbox payment moves the owner's funds into the user's allocation", async () => {
  const { m4, deps } = sandboxSetup(30_000_000n);
  const outcome = await creditPrepaidPayment(endUserPayment(), deps);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(m4.calls.map((c) => c.op), ["getActor", "getGrant", "fundAllocation"], "no grant leg");
  assert.equal(m4.calls[2].ref, "prepaid-alloc:v1:sbx:acct_merchant:pi_123");
  assert.equal(outcome.receipt.grantAppliedAt, null);
});

test("a sandbox payment the owner's funds do not cover is held, and an owner's test payment funds nothing", async () => {
  const short = sandboxSetup(19_999_999n);
  const held = await creditPrepaidPayment(endUserPayment(), short.deps);
  assert.equal(held.status, "held");
  assert.match(held.receipt.lastError ?? "", /^sandbox_funds_short/);
  assert.ok(!short.m4.calls.some((c) => c.op === "fundAllocation" || c.op === "fundGrant"));

  const owner = sandboxSetup(100_000_000n);
  const parked = await creditPrepaidPayment(ownerPayment(), owner.deps);
  assert.equal(parked.status, "held");
  assert.match(parked.receipt.lastError ?? "", /^test_payment_funds_no_grant/);
  assert.equal(owner.m4.calls.length, 0);
});

test("a live payment funds the grant whatever the test-payment setting", async () => {
  const { m4, deps } = sandboxSetup(0n);
  const outcome = await creditPrepaidPayment(endUserPayment({ livemode: true }), deps);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(m4.calls.map((c) => c.op), ["getActor", "fundGrant", "fundAllocation"]);
});
