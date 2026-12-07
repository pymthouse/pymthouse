import assert from "node:assert/strict";
import test from "node:test";

import { appUserWalletReader } from "@/lib/openmeter/app-user-wallet-reading";
import type { WalletCreditSource } from "@/lib/openmeter/wallet-credit-reading";

function source(over: Partial<WalletCreditSource> = {}): WalletCreditSource {
  const customers: Record<string, string> = { eu_1: "cus_eu", "app_1:ext-1": "cus_legacy" };
  const balances: Record<string, { live: string; pending: string }> = {
    cus_eu: { live: "8", pending: "0" },
    cus_legacy: { live: "3", pending: "1" },
  };
  return {
    configured: () => true,
    findCustomerId: async (key) => customers[key] ?? null,
    creditBalance: async (id) => balances[id] ?? null,
    grants: async (id) =>
      id === "cus_eu"
        ? [{ name: "pymthouse topup", amount: "5", status: "active", currency: "USD" }]
        : [{ name: "pymthouse onramp", amount: "10", status: "active" }],
    ...over,
  };
}

test("an app user's credit is the sum of their customers for the app, split into paid and free", async () => {
  assert.deepEqual(await appUserWalletReader(source())(["eu_1", "app_1:ext-1", "eu_1"]), {
    kind: "read",
    balanceUsdMicros: 11_000_000n,
    paidUsdMicros: 8_000_000n,
    freeUsdMicros: 3_000_000n,
    pendingUsdMicros: 1_000_000n,
    unknownGrantNames: [],
  });
  assert.deepEqual(await appUserWalletReader(source())(["eu_2"]), { kind: "none" });
});

test("anything unreadable makes the whole reading unreadable, never zero", async () => {
  const noBalance = source({ creditBalance: async () => null });
  assert.equal((await appUserWalletReader(noBalance)(["eu_1"])).kind, "unreadable");
  const failing = source({
    findCustomerId: async () => {
      throw new Error("konnect 502");
    },
  });
  assert.deepEqual(await appUserWalletReader(failing)(["eu_1"]), { kind: "unreadable", detail: "konnect 502" });
  assert.equal((await appUserWalletReader(source({ configured: () => false }))(["eu_1"])).kind, "unreadable");
});

test("grants from sources PymtHouse does not know are named, so they are not dropped as free", async () => {
  const odd = source({
    grants: async () => [
      { name: "pymthouse topup", amount: "5", status: "active", currency: "USD" },
      { name: "pymthouse promo", amount: "1", status: "active" },
      { name: "legacy credit", amount: "4", status: "active" },
      { name: "old thing", amount: "4", status: "voided" },
    ],
  });
  const reading = await appUserWalletReader(odd)(["eu_1"]);
  assert.deepEqual(reading.kind === "read" && reading.unknownGrantNames, ["legacy credit"]);
});
