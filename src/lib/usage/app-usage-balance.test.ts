import assert from "node:assert/strict";
import test from "node:test";

import type { PayerBalanceRead } from "@/lib/balance/payer-balance";
import type { UsageBalanceAllowance } from "@/lib/openmeter/spendable-allowance";
import { handleAppUsageBalanceGet } from "@/lib/usage/app-usage-handlers";

const OPENMETER: UsageBalanceAllowance = {
  balanceUsdMicros: "100",
  consumedUsdMicros: "0",
  lifetimeGrantedUsdMicros: "100",
  hasAccess: true,
  remainingUsdMicros: "100",
  spendableUsdMicros: "250",
};

function answering(result: PayerBalanceRead<UsageBalanceAllowance>) {
  const asked: unknown[] = [];
  const read = async (payer: unknown) => {
    asked.push(payer);
    return result;
  };
  return { read, asked };
}

const APP = { id: "dev_app_1" };

test("an openmeter payer's balance answers as before, with its source", async () => {
  const { read, asked } = answering({ kind: "ok", balance: { source: "openmeter", view: OPENMETER } });
  const response = await handleAppUsageBalanceGet({ app: APP, externalUserId: " u1 " }, read);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { externalUserId: "u1", source: "openmeter", ...OPENMETER });
  assert.deepEqual(asked, [{ appOrClientId: "dev_app_1", externalUserId: "u1" }]);
});

test("an m4 payer's balance is their allocation", async () => {
  const { read } = answering({
    kind: "ok",
    balance: {
      source: "clearinghouse",
      asOf: new Date("2026-12-05T08:00:00Z"),
      allocationId: "alloc_1",
      status: "active",
      availableUsdMicros: 4_999_967n,
      grantedUsdMicros: 5_000_000n,
      spentUsdMicros: 33n,
    },
  });
  const body = await (await handleAppUsageBalanceGet({ app: APP, externalUserId: "u1" }, read)).json();
  assert.equal(body.source, "clearinghouse");
  assert.equal(body.spendableUsdMicros, "4999967");
  assert.equal(body.hasAccess, true);
});

test("not configured, unreadable and missing payer each answer as they say", async (t) => {
  t.mock.method(console, "warn", () => {});
  const notConfigured = await handleAppUsageBalanceGet({ app: APP, externalUserId: "u1" }, answering({ kind: "not_configured" }).read);
  assert.equal(notConfigured.status, 503);
  assert.deepEqual(await notConfigured.json(), { error: "OpenMeter not configured" });

  const down = await handleAppUsageBalanceGet(
    { app: APP, externalUserId: "u1" },
    answering({ kind: "unavailable", detail: "down" }).read,
  );
  assert.equal(down.status, 503);
  assert.equal((await down.json()).code, "balance_unavailable");

  const { read, asked } = answering({ kind: "not_configured" });
  const missing = await handleAppUsageBalanceGet({ app: APP, externalUserId: "  " }, read);
  assert.equal(missing.status, 400);
  assert.deepEqual(asked, []);
});
