import assert from "node:assert/strict";
import test from "node:test";

import { RetryableCreditError } from "@/lib/clearinghouse/errors";
import { creditPrepaidPayment, retryDelayMs } from "@/lib/clearinghouse/prepaid-credit";
import { receiptAdvance } from "@/lib/events/command";
import { commandHandlerDeps, handleCommand, RECHECK_MS } from "@/lib/events/handlers";
import { creditDeps, ACTOR, endUserPayment, fakeM4, memoryReceiptStore, ownerPayment, receiptKey } from "@/test-utils/clearinghouse";

function setup() {
  const store = memoryReceiptStore();
  const m4 = fakeM4(ACTOR);
  const clock = { now: new Date("2026-12-07T12:00:00Z") };
  const credit = creditDeps(store, m4.port, clock);
  return { store, m4, clock, credit, deps: commandHandlerDeps(credit) };
}

test("a command for a receipt that does not exist, or is settled, is done", async () => {
  const { credit, deps, m4 } = setup();
  assert.deepEqual(await handleCommand(receiptAdvance(ownerPayment()), deps), { status: "done" });
  await creditPrepaidPayment(ownerPayment(), credit);
  assert.deepEqual(await handleCommand(receiptAdvance(ownerPayment()), deps), { status: "done" });
  assert.equal(m4.calls.length, 1);
});

test("a retry not yet due waits for its time, then completes", async () => {
  const { credit, deps, clock, store, m4 } = setup();
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(ownerPayment(), credit), RetryableCreditError);
  const due = new Date(clock.now.getTime() + retryDelayMs(1));
  assert.deepEqual(await handleCommand(receiptAdvance(ownerPayment()), deps), { status: "later", at: due });
  clock.now = due;
  assert.deepEqual(await handleCommand(receiptAdvance(ownerPayment()), deps), { status: "done" });
  assert.equal((await store.get(receiptKey(ownerPayment())))?.state, "completed");
});

test("a transient failure in the worker waits for the saga's own backoff", async () => {
  const { credit, deps, clock, store, m4 } = setup();
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  await assert.rejects(creditPrepaidPayment(ownerPayment(), credit), RetryableCreditError);
  clock.now = new Date(clock.now.getTime() + retryDelayMs(1));
  m4.next("fundGrant", { kind: "transient", detail: "HTTP 503" });
  const outcome = await handleCommand(receiptAdvance(ownerPayment()), deps);
  const row = await store.get(receiptKey(ownerPayment()));
  assert.equal(row?.state, "retry_due");
  assert.deepEqual(outcome, { status: "later", at: row?.nextAttemptAt });
  assert.equal(row?.nextAttemptAt?.getTime(), clock.now.getTime() + retryDelayMs(2));
});

test("a receipt another delivery holds waits for its lease, and one whose claim is lost looks again a minute later", async () => {
  const { credit, deps, clock, store } = setup();
  const payment = endUserPayment();
  await store.open(payment, { state: "received", lastError: null, nextAttemptAt: null, now: clock.now });
  const leaseUntil = new Date(clock.now.getTime() + 120_000);
  await store.claim(receiptKey(payment), clock.now, leaseUntil);
  assert.deepEqual(await handleCommand(receiptAdvance(payment), deps), { status: "later", at: leaseUntil });

  const racing = commandHandlerDeps(credit);
  racing.receipts.get = async () => ({ ...(await store.get(receiptKey(payment)))!, leaseExpiresAt: null });
  assert.deepEqual(await handleCommand(receiptAdvance(payment), racing), {
    status: "later",
    at: new Date(clock.now.getTime() + RECHECK_MS),
  });
});

test("an unexpected failure is thrown, for the worker to retry", async () => {
  const { deps, clock, store } = setup();
  await store.open(ownerPayment(), { state: "received", lastError: null, nextAttemptAt: null, now: clock.now });
  deps.receipts.advance = async () => {
    throw new Error("connection reset");
  };
  await assert.rejects(handleCommand(receiptAdvance(ownerPayment()), deps), /connection reset/);
});
