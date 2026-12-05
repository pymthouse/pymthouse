import assert from "node:assert/strict";
import test from "node:test";

import type { PayerBalanceRead } from "@/lib/balance/payer-balance";
import { readPayerBalance, type PayerBalanceDeps } from "@/lib/balance/read-payer-balance";
import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import type { M4Allowance } from "@/lib/clearinghouse/m4-client";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const AS_OF = new Date("2026-12-05T08:00:00Z");
const PAYER = { appOrClientId: "app_public", externalUserId: "router-smoke" };
const ALLOWANCE: M4Allowance = {
  status: "active",
  grantedUsdMicros: 5_000_000n,
  spentUsdMicros: 33n,
  availableUsdMicros: 4_999_967n,
};

function binding(authority: AppBalanceBinding["authority"], sandbox: string | null = ACTOR.tenantId): AppBalanceBinding {
  return { appId: "dev_app_1", ownerId: "owner_1", authority, m4Tenants: { live: null, sandbox } };
}

function deps(over: Partial<PayerBalanceDeps> & { allowance?: M4Allowance | null } = {}) {
  const m4 = fakeM4(ACTOR, { allowance: over.allowance === undefined ? ALLOWANCE : over.allowance });
  const made: PayerBalanceDeps = {
    loadBinding: async () => binding("m4"),
    livemode: async () => false,
    endUser: async () => ({ id: "1b36a6d1" }),
    m4: m4.port,
    now: () => AS_OF,
    ...over,
  };
  return { deps: made, m4 };
}

const noOpenMeter = async () => {
  throw new Error("an m4 app never reads OpenMeter");
};

test("an m4 app's payer reads their allocation in the owner's tenant for the app's plane", async () => {
  const { deps: d, m4 } = deps();
  const read = await readPayerBalance(PAYER, noOpenMeter, d);
  assert.deepEqual(read, {
    kind: "ok",
    balance: {
      source: "clearinghouse",
      asOf: AS_OF,
      allocationId: ACTOR.allocationId,
      status: "active",
      availableUsdMicros: 4_999_967n,
      grantedUsdMicros: 5_000_000n,
      spentUsdMicros: 33n,
    },
  });
  assert.deepEqual(m4.calls, [{ op: "getActor", tenantId: ACTOR.tenantId }]);
});

test("a payer who has paid nothing yet has a real zero, and nothing is allotted to find out", async () => {
  const cases: Array<[string, Partial<PayerBalanceDeps>]> = [
    ["no billing configuration", { livemode: async () => null }],
    ["no tenant for the plane", { loadBinding: async () => binding("m4", null) }],
    ["no end user", { endUser: async () => null }],
  ];
  for (const [name, over] of cases) {
    const { deps: d, m4 } = deps(over);
    const read = await readPayerBalance(PAYER, noOpenMeter, d);
    assert.equal(read.kind, "ok", name);
    const balance = read.kind === "ok" ? read.balance : null;
    assert.deepEqual(
      balance && balance.source === "clearinghouse" && [balance.allocationId, balance.availableUsdMicros],
      [null, 0n],
      name,
    );
    assert.deepEqual(m4.calls, [], name);
  }
  const { deps: d, m4 } = deps();
  m4.next("getActor", { kind: "permanent", status: 404, detail: "HTTP 404: no allocation" });
  const notAllotted = await readPayerBalance(PAYER, noOpenMeter, d);
  assert.equal(notAllotted.kind === "ok" && notAllotted.balance.source === "clearinghouse" && notAllotted.balance.allocationId, null);
});

test("a clearinghouse or provider that cannot be read is unavailable, never zero", async () => {
  const { deps: down, m4 } = deps();
  m4.next("getActor", { kind: "transient", detail: "HTTP 502: bad gateway" });
  assert.deepEqual(await readPayerBalance(PAYER, noOpenMeter, down), { kind: "unavailable", detail: "HTTP 502: bad gateway" });

  const { deps: refused, m4: m4Refused } = deps();
  m4Refused.next("getActor", { kind: "permanent", status: 403, detail: "HTTP 403: denied" });
  assert.equal((await readPayerBalance(PAYER, noOpenMeter, refused)).kind, "unavailable");

  for (const allowance of [null, { ...ALLOWANCE, availableUsdMicros: null }]) {
    const read = await readPayerBalance(PAYER, noOpenMeter, deps({ allowance }).deps);
    assert.equal(read.kind, "unavailable");
  }
});

test("an openmeter app, or one PymtHouse does not know, reads OpenMeter through the caller's read", async () => {
  for (const loadBinding of [async () => binding("openmeter"), async () => null]) {
    const { deps: d, m4 } = deps({ loadBinding });
    const seen: unknown[] = [];
    const read: PayerBalanceRead<{ spendable: string }> = await readPayerBalance(
      PAYER,
      async (payer) => {
        seen.push(payer);
        return { spendable: "7" };
      },
      d,
    );
    assert.deepEqual(read, { kind: "ok", balance: { source: "openmeter", view: { spendable: "7" } } });
    assert.deepEqual(seen, [{ clientId: "app_public", externalUserId: "router-smoke" }]);
    assert.deepEqual(m4.calls, []);
  }
  const { deps: d } = deps({ loadBinding: async () => binding("openmeter") });
  assert.deepEqual(await readPayerBalance(PAYER, async () => null, d), { kind: "not_configured" });
});
