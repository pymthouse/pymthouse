import assert from "node:assert/strict";
import test from "node:test";

import type { ClearinghouseBalance } from "@/lib/balance/payer-balance";
import {
  balanceUnavailableResponse,
  clearinghouseCreditBalanceBody,
  clearinghouseUsageBalanceBody,
} from "@/lib/balance/payer-balance-responses";

const BALANCE: ClearinghouseBalance = {
  source: "clearinghouse",
  asOf: new Date("2026-12-05T08:00:00Z"),
  allocationId: "alloc_1",
  status: "active",
  availableUsdMicros: 4_999_967n,
  grantedUsdMicros: 5_000_000n,
  spentUsdMicros: 33n,
};

test("usage/balance for an m4 payer: what is available is the balance, granted and spent are the allocation's", () => {
  assert.deepEqual(clearinghouseUsageBalanceBody("u1", BALANCE), {
    externalUserId: "u1",
    source: "clearinghouse",
    asOf: "2026-12-05T08:00:00.000Z",
    balanceUsdMicros: "4999967",
    remainingUsdMicros: "4999967",
    spendableUsdMicros: "4999967",
    lifetimeGrantedUsdMicros: "5000000",
    consumedUsdMicros: "33",
    allocationStatus: "active",
    hasAccess: true,
  });
});

test("only an active allocation with money available gives access; unknown amounts stay null", () => {
  const cases: Array<[Partial<ClearinghouseBalance>, boolean]> = [
    [{ status: "paused" }, false],
    [{ availableUsdMicros: 0n }, false],
    [{ availableUsdMicros: -5n }, false],
    [{ allocationId: null, status: null, availableUsdMicros: 0n }, false],
  ];
  for (const [over, access] of cases) {
    assert.equal(clearinghouseUsageBalanceBody("u1", { ...BALANCE, ...over }).hasAccess, access);
  }
  const unknown = clearinghouseUsageBalanceBody("u1", { ...BALANCE, grantedUsdMicros: null, spentUsdMicros: null });
  assert.equal(unknown.lifetimeGrantedUsdMicros, null);
  assert.equal(unknown.consumedUsdMicros, null);
});

test("allowances for an m4 payer: live and settled are what is available, in dollars", () => {
  assert.deepEqual(clearinghouseCreditBalanceBody("u1", { ...BALANCE, availableUsdMicros: -250_000n }), {
    externalUserId: "u1",
    source: "clearinghouse",
    customerId: null,
    currency: "USD",
    live: "-0.250000",
    pending: null,
    settled: "-0.250000",
    retrievedAt: "2026-12-05T08:00:00.000Z",
    availableUsdMicros: "-250000",
    grantedUsdMicros: "5000000",
    spentUsdMicros: "33",
    allocationStatus: "active",
  });
});

test("an unreadable balance is a 503 that keeps the clearinghouse's words out of the answer", async (t) => {
  const warned: string[] = [];
  t.mock.method(console, "warn", (line: string) => warned.push(line));
  const response = balanceUnavailableResponse("HTTP 502 from http://clearinghouse.railway.internal:8081");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  const body = await response.json();
  assert.deepEqual(body, { error: "The balance cannot be read right now", code: "balance_unavailable" });
  assert.match(warned[0], /clearinghouse\.railway\.internal/);
});
