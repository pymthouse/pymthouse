import assert from "node:assert/strict";
import test from "node:test";

import { ownerWalletReader, type OwnerWalletSource } from "@/lib/openmeter/owner-wallet-reading";
import type { OpenMeterSubscriptionView } from "@/lib/openmeter/subscription-read";

const subscription = (planKey: string, status = "active"): OpenMeterSubscriptionView => ({
  id: `sub_${planKey}`,
  status,
  customerId: "cus_1",
  planKey,
  planId: `plan_${planKey}`,
  activeFrom: null,
  activeTo: null,
});

function source(over: Partial<OwnerWalletSource> = {}): OwnerWalletSource & { subjects: string[][] } {
  const subjects: string[][] = [];
  return {
    subjects,
    configured: () => true,
    findCustomerId: async (key) => (key === "owner-1" ? "cus_1" : null),
    creditBalance: async () => ({ live: "12.5", pending: "0" }),
    grants: async () => [
      { name: "pymthouse topup", amount: "20", status: "active", currency: "USD" },
      { name: "pymthouse manual", amount: "3", status: "active" },
    ],
    subscriptions: async () => [subscription("pymthouse_owner_starter")],
    includedUsdMicros: async () => 5_000_000n,
    usedUsdMicros: async (s) => {
      subjects.push(s);
      return 3_250_000n;
    },
    now: () => new Date("2026-12-07T00:00:00Z"),
    ...over,
  };
}

const READ = { payerId: "owner-1", meterClientIds: ["app_default", "app_mine"] };

test("a Starter wallet reads its prepaid credit and the trial left this cycle", async () => {
  const src = source();
  assert.deepEqual(await ownerWalletReader(src)(READ), {
    kind: "read",
    balanceUsdMicros: 12_500_000n,
    paidUsdMicros: 12_500_000n,
    freeUsdMicros: 0n,
    pendingUsdMicros: 0n,
    trialUsdMicros: 1_750_000n,
    plan: "starter",
  });
  assert.ok(src.subjects[0].includes("owner-1"), "usage is read for the owner's subjects");
  assert.ok(src.subjects[0].some((s) => s.includes("app_mine")), "and their apps' compound subjects");
});

test("a used-up trial is zero, Owner Paid has no trial, and no plan reads as none", async () => {
  const usedUp = source({ usedUsdMicros: async () => 9_000_000n });
  assert.equal(((await ownerWalletReader(usedUp)(READ)) as { trialUsdMicros: bigint }).trialUsdMicros, 0n);
  const paid = source({ subscriptions: async () => [subscription("pymthouse_owner_starter"), subscription("pymthouse_owner_paid")] });
  assert.deepEqual(await ownerWalletReader(paid)(READ), {
    kind: "read",
    balanceUsdMicros: 12_500_000n,
    paidUsdMicros: 12_500_000n,
    freeUsdMicros: 0n,
    pendingUsdMicros: 0n,
    trialUsdMicros: 0n,
    plan: "paid",
  });
  const cancelled = source({ subscriptions: async () => [subscription("pymthouse_owner_starter", "canceled")] });
  assert.equal(((await ownerWalletReader(cancelled)(READ)) as { plan: string }).plan, "none");
});

test("credit still arriving and a debt are reported as they are", async () => {
  const src = source({ creditBalance: async () => ({ live: "-4", pending: "20" }) });
  const reading = await ownerWalletReader(src)(READ);
  assert.equal((reading as { balanceUsdMicros: bigint }).balanceUsdMicros, -4_000_000n);
  assert.equal((reading as { paidUsdMicros: bigint }).paidUsdMicros, 0n);
  assert.equal((reading as { freeUsdMicros: bigint }).freeUsdMicros, 0n);
  assert.equal((reading as { pendingUsdMicros: bigint }).pendingUsdMicros, 20_000_000n);
});

test("no customer is no wallet; anything unreadable is never read as zero", async () => {
  assert.deepEqual(await ownerWalletReader(source())({ ...READ, payerId: "owner-2" }), { kind: "none" });
  const failures: Partial<OwnerWalletSource>[] = [
    { configured: () => false },
    { findCustomerId: async () => Promise.reject(new Error("konnect 502")) },
    { creditBalance: async () => null },
    { grants: async () => Promise.reject(new Error("grants 500")) },
    { grants: async () => [{ name: "pymthouse topup", amount: "not money" }] },
    { subscriptions: async () => Promise.reject(new Error("timeout")) },
    { includedUsdMicros: async () => Promise.reject(new Error("plan gone")) },
    { usedUsdMicros: async () => Promise.reject(new Error("meter down")) },
  ];
  for (const failure of failures) {
    assert.equal((await ownerWalletReader(source(failure))(READ)).kind, "unreadable");
  }
});

test("free credit is taken as spent first: the balance is paid up to what was paid in, the rest free", async () => {
  type Split = { paidUsdMicros: bigint; freeUsdMicros: bigint };
  const read = async (live: string, grants: Awaited<ReturnType<OwnerWalletSource["grants"]>>) =>
    (await ownerWalletReader(source({ creditBalance: async () => ({ live, pending: "0" }), grants: async () => grants }))(READ)) as Split;
  const mixed = [
    { name: "pymthouse topup", amount: "10" },
    { name: "pymthouse onramp", amount: "5" },
    { name: "pymthouse promo", amount: "8" },
  ];
  assert.deepEqual(await read("20", mixed).then(({ paidUsdMicros, freeUsdMicros }) => [paidUsdMicros, freeUsdMicros]), [15_000_000n, 5_000_000n]);
  assert.deepEqual(await read("6", mixed).then(({ paidUsdMicros, freeUsdMicros }) => [paidUsdMicros, freeUsdMicros]), [6_000_000n, 0n]);
  const ignored = [
    { name: "pymthouse topup", amount: "10", status: "voided" },
    { name: "pymthouse topup", amount: "10", currency: "EUR" },
    { name: "someone else's grant", amount: "10" },
  ];
  assert.deepEqual(await read("7", ignored).then(({ paidUsdMicros, freeUsdMicros }) => [paidUsdMicros, freeUsdMicros]), [0n, 7_000_000n], "unknown sources are free");
});
