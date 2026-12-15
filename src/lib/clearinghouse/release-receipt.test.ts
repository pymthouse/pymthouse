import assert from "node:assert/strict";
import test from "node:test";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { RetryableCreditError } from "@/lib/clearinghouse/errors";
import { creditPrepaidPayment, holdPrepaidPayment } from "@/lib/clearinghouse/prepaid-credit";
import {
  formatReceiptId,
  parseReceiptId,
  ReceiptReleaseError,
  releaseReceipt,
  type ReleaseDeps,
} from "@/lib/clearinghouse/release-receipt";
import type { Command } from "@/lib/events/command";
import { receiptAdvance } from "@/lib/events/command";
import { commandHandlerDeps, handleCommand } from "@/lib/events/handlers";
import { CommandPublishError } from "@/lib/events/publish";
import {
  ACTOR,
  creditDeps,
  endUserPayment,
  fakeM4,
  memoryReceiptStore,
  ownerPayment,
  receiptKey,
} from "@/test-utils/clearinghouse";

// Fixture payments are sandbox; the sandbox plane funds ACTOR's tenant.
const binding: AppBalanceBinding = {
  appId: "dev_app_1",
  ownerId: "owner_1",
  authority: "m4",
  m4Tenants: { live: "tenant_live", sandbox: ACTOR.tenantId },
};

function setup(bound: AppBalanceBinding | null = binding) {
  const store = memoryReceiptStore();
  const m4 = fakeM4(ACTOR);
  const clock = { now: new Date("2026-11-30T12:00:00Z") };
  const credit = creditDeps(store, m4.port, clock);
  const published: Command[] = [];
  const release: ReleaseDeps = {
    store,
    loadBinding: async () => bound,
    now: credit.now,
    publish: async (commands) => {
      published.push(...commands);
    },
  };
  return { store, m4, clock, credit, release, published };
}

const who = { operator: "alice", reason: "M4 upgraded to accept expected_allocation_id" };

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err) => err instanceof ReceiptReleaseError && err.code === code);
}

test("receipt ids round-trip and reject malformed input", () => {
  const key = { livemode: true, stripeAccountId: "acct_1", paymentIntentId: "pi_1" };
  assert.equal(formatReceiptId(key), "live:acct_1:pi_1");
  assert.deepEqual(parseReceiptId("live:acct_1:pi_1"), key);
  assert.deepEqual(parseReceiptId("sbx:platform:pi_2"), { livemode: false, stripeAccountId: "platform", paymentIntentId: "pi_2" });
  for (const bad of ["prod:acct_1:pi_1", "live:cus_1:pi_1", "live:acct_1:ch_1", "live:acct_1:pi_1:x", "::"]) {
    assert.throws(() => parseReceiptId(bad), ReceiptReleaseError);
  }
});

test("a needs_operator receipt is released to retry_due now, keeping its history, and the worker finishes it", async () => {
  const { store, m4, clock, credit, release, published } = setup();
  const payment = endUserPayment();
  m4.next("fundAllocation", { kind: "permanent", status: 422, detail: "HTTP 422: extra field" });
  assert.equal((await creditPrepaidPayment(payment, credit)).status, "needs_operator");

  const released = await releaseReceipt(receiptKey(payment), who, release);
  assert.equal(released.state, "retry_due");
  assert.equal(released.nextAttemptAt?.getTime(), clock.now.getTime());
  assert.equal(released.leaseExpiresAt, null);
  assert.match(released.lastError ?? "", /^released by alice at 2026-11-30T12:00:00.000Z from needs_operator: M4 upgraded/);
  assert.match(released.lastError ?? "", /previous: HTTP 422: extra field$/);
  assert.ok(released.grantAppliedAt, "the applied grant leg is not repeated");

  assert.deepEqual(
    published.map((command) => [command.type, command.subject]),
    [["receipt.advance", receiptKey(payment)]],
  );
  assert.deepEqual(await handleCommand(published[0], commandHandlerDeps(credit)), { status: "done" });
  assert.equal(m4.calls.filter((c) => c.op === "fundGrant").length, 1);
  assert.equal((await store.get(receiptKey(payment)))?.state, "completed");
});

test("a release whose command is not published says how to publish it, and stays released", async () => {
  const { store, credit, release } = setup();
  await holdPrepaidPayment(ownerPayment(), "client_not_owned_by_owner", credit);
  const failing: ReleaseDeps = {
    ...release,
    publish: async () => {
      throw new CommandPublishError("the settlement producer answered 503");
    },
  };
  await assert.rejects(
    releaseReceipt(receiptKey(ownerPayment()), who, failing),
    (err) =>
      err instanceof ReceiptReleaseError &&
      err.code === "not_published" &&
      err.message.includes("clearinghouse-advance-receipts.ts --receipt sbx:"),
  );
  assert.equal((await store.get(receiptKey(ownerPayment())))?.state, "retry_due");
  assert.equal(receiptAdvance(receiptKey(ownerPayment())).type, "receipt.advance");
});

test("a held receipt can be released", async () => {
  const { credit, release } = setup();
  await holdPrepaidPayment(ownerPayment(), "client_not_owned_by_owner", credit);
  const released = await releaseReceipt(receiptKey(ownerPayment()), who, release);
  assert.equal(released.state, "retry_due");
  assert.match(released.lastError ?? "", /from held: .* \| previous: client_not_owned_by_owner$/);
});

test("completed, in-flight and missing receipts are refused, and nothing changes", async () => {
  const { store, m4, credit, release } = setup();
  await creditPrepaidPayment(ownerPayment(), credit);
  await rejectsWith(releaseReceipt(receiptKey(ownerPayment()), who, release), "already_completed");
  assert.equal((await store.get(receiptKey(ownerPayment())))?.state, "completed");

  const retrying = endUserPayment({ paymentIntentId: "pi_retry" });
  m4.next("getActor", { kind: "transient", detail: "down" });
  await assert.rejects(creditPrepaidPayment(retrying, credit), RetryableCreditError);
  await rejectsWith(releaseReceipt(receiptKey(retrying), who, release), "not_parked");

  await rejectsWith(releaseReceipt(receiptKey(endUserPayment({ paymentIntentId: "pi_none" })), who, release), "not_found");
  await rejectsWith(releaseReceipt(receiptKey(ownerPayment()), { operator: "", reason: "x" }, release), "invalid_request");
});

test("release refuses a receipt pinned to a tenant its plane is not bound to", async () => {
  const { store, credit, release } = setup({ ...binding, m4Tenants: { live: ACTOR.tenantId, sandbox: null } });
  await holdPrepaidPayment(ownerPayment(), "tenant_unbound_for_plane", credit);
  await rejectsWith(releaseReceipt(receiptKey(ownerPayment()), who, release), "tenant_mismatch");
  assert.equal((await store.get(receiptKey(ownerPayment())))?.state, "held");
});

test("release refuses a receipt whose app was deleted", async () => {
  const { store, credit, release } = setup();
  const payment = endUserPayment({ appId: null });
  await holdPrepaidPayment(payment, "app_deleted", credit);
  await rejectsWith(releaseReceipt(payment, who, release), "app_deleted");
  assert.equal((await store.get(payment))?.state, "held");
});
