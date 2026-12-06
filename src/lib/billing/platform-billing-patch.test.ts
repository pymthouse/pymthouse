import assert from "node:assert/strict";
import test from "node:test";

import { parsePlatformBillingPatch, readUsdMicros } from "@/lib/billing/platform-billing-patch";

test("USD micros are non-negative integers, as strings or numbers", () => {
  assert.equal(readUsdMicros(" 5000000 "), "5000000");
  assert.equal(readUsdMicros(5_000_000.9), "5000000");
  assert.equal(readUsdMicros("0"), "0");
  assert.equal(readUsdMicros("-1"), null);
  assert.equal(readUsdMicros("5e6"), null);
  assert.equal(readUsdMicros(Number.NaN), null);
  assert.equal(readUsdMicros(undefined), null);
});

test("the platform PATCH takes either field alone, or both", () => {
  assert.deepEqual(parsePlatformBillingPatch({ builderStarterCreditUsdMicros: "5000000" }), {
    ok: true,
    value: { ownerStarter: null, builderStarterCreditUsdMicros: "5000000" },
  });
  assert.deepEqual(parsePlatformBillingPatch({ builderStarterCreditUsdMicros: 0 }), {
    ok: true,
    value: { ownerStarter: null, builderStarterCreditUsdMicros: "0" },
  });
  assert.deepEqual(parsePlatformBillingPatch({ ownerStarterIncludedUsdMicros: "5000000", resync: true }), {
    ok: true,
    value: {
      ownerStarter: { ownerStarterIncludedUsdMicros: "5000000", ownerStarterPlanName: undefined, resyncSubscribers: true },
      builderStarterCreditUsdMicros: null,
    },
  });
  const both = parsePlatformBillingPatch({
    ownerStarterIncludedUsdMicros: "1",
    builderStarterCreditUsdMicros: "2",
    ownerStarterPlanName: "  Starter  ",
    resyncSubscribers: true,
  });
  assert.ok(both.ok);
  assert.equal(both.value.builderStarterCreditUsdMicros, "2");
  assert.equal(both.value.ownerStarter?.resyncSubscribers, true);
  assert.equal(typeof both.value.ownerStarter?.ownerStarterPlanName, "string");
});

test("the platform PATCH refuses an empty body, bad amounts and a bad plan name", () => {
  assert.match(errorOf({}), /or both/);
  assert.match(errorOf({ ownerStarterIncludedUsdMicros: "-5" }), /ownerStarterIncludedUsdMicros/);
  assert.match(errorOf({ ownerStarterIncludedUsdMicros: "5", builderStarterCreditUsdMicros: "x" }), /builderStarterCreditUsdMicros/);
  assert.ok(errorOf({ ownerStarterIncludedUsdMicros: "5", ownerStarterPlanName: "x".repeat(500) }).length > 0);
});

function errorOf(body: Record<string, unknown>): string {
  const parsed = parsePlatformBillingPatch(body);
  assert.equal(parsed.ok, false);
  return parsed.ok ? "" : parsed.error;
}
