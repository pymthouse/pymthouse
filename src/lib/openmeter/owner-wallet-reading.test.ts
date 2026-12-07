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
    paidUsdMicros: 12_500_000n,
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
    paidUsdMicros: 12_500_000n,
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
  assert.equal((reading as { paidUsdMicros: bigint }).paidUsdMicros, -4_000_000n);
  assert.equal((reading as { pendingUsdMicros: bigint }).pendingUsdMicros, 20_000_000n);
});

test("no customer is no wallet; anything unreadable is never read as zero", async () => {
  assert.deepEqual(await ownerWalletReader(source())({ ...READ, payerId: "owner-2" }), { kind: "none" });
  const failures: Partial<OwnerWalletSource>[] = [
    { configured: () => false },
    { findCustomerId: async () => Promise.reject(new Error("konnect 502")) },
    { creditBalance: async () => null },
    { subscriptions: async () => Promise.reject(new Error("timeout")) },
    { includedUsdMicros: async () => Promise.reject(new Error("plan gone")) },
    { usedUsdMicros: async () => Promise.reject(new Error("meter down")) },
  ];
  for (const failure of failures) {
    assert.equal((await ownerWalletReader(source(failure))(READ)).kind, "unreadable");
  }
});
