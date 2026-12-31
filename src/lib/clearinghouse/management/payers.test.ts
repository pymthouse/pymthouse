import assert from "node:assert/strict";
import test from "node:test";

import type { M4AllocationRead, M4Result } from "@/lib/clearinghouse/m4-client";
import { listTenantPayers, type PayerRoute, type TenantPayerDeps } from "@/lib/clearinghouse/management/payers";

const TENANT = { appId: "app_demo", livemode: false, tenantId: "t_now" };
const PAGE = { page: 1, pageSize: 25 };
const AT = new Date("2026-12-30T00:00:00Z");

function route(payerId: string, over: Partial<PayerRoute> = {}): PayerRoute {
  return { payerId, tenantId: "t_now", actorId: `eu_${payerId}`, allocationId: `alloc_${payerId}`, createdAt: AT, ...over };
}

function allocation(actorId: string, allowance: M4AllocationRead["allowance"]): M4Result<M4AllocationRead> {
  return {
    kind: "applied",
    value: { tenantId: "t_now", actorId, allocationId: `alloc_${actorId}`, status: "active", currency: "USD", allowance },
  };
}

function deps(routes: PayerRoute[], answers: Record<string, M4Result<M4AllocationRead>>) {
  const asked: string[] = [];
  const d: TenantPayerDeps = {
    routes: async () => ({ items: routes, total: routes.length }),
    m4: {
      getActor: (tenantId, actorId) => {
        asked.push(`${tenantId}/${actorId}`);
        // An actor with no answer listed never answers.
        return actorId in answers ? Promise.resolve(answers[actorId]) : new Promise(() => {});
      },
    },
    deadlineMs: 20,
  };
  return { deps: d, asked };
}

test("each payer on the page is shown with what the provider reports for its allocation", async () => {
  const { deps: d } = deps([route("u1")], {
    eu_u1: allocation("eu_u1", { status: "active", grantedUsdMicros: 10_000_000n, spentUsdMicros: 2_500_000n, availableUsdMicros: 7_500_000n }),
  });
  const list = await listTenantPayers(TENANT, PAGE, d);
  assert.equal(list.total, 1);
  assert.deepEqual(list.items[0].balance, {
    kind: "ok",
    status: "active",
    grantedUsdMicros: "10000000",
    spentUsdMicros: "2500000",
    availableUsdMicros: "7500000",
  });
  assert.equal(list.items[0].inFormerTenant, false);
});

test("an amount the provider did not give is unknown, and an overdrawn allocation is negative", async () => {
  const { deps: d } = deps([route("u1")], {
    eu_u1: allocation("eu_u1", { status: "exhausted", grantedUsdMicros: null, spentUsdMicros: 5n, availableUsdMicros: -3n }),
  });
  const [payer] = (await listTenantPayers(TENANT, PAGE, d)).items;
  assert.deepEqual(payer.balance, {
    kind: "ok",
    status: "exhausted",
    grantedUsdMicros: null,
    spentUsdMicros: "5",
    availableUsdMicros: "-3",
  });
});

test("an owner wallet holds no allocation and costs no clearinghouse call", async () => {
  const { deps: d, asked } = deps([route("owner:u9", { actorId: null, allocationId: null })], {});
  const [payer] = (await listTenantPayers(TENANT, PAGE, d)).items;
  assert.deepEqual(payer.balance, { kind: "none" });
  assert.deepEqual(asked, []);
});

test("a balance that does not answer in time, or fails, is unavailable and holds up no other row", async () => {
  const { deps: d } = deps([route("slow"), route("down"), route("ok")], {
    eu_down: { kind: "transient", detail: "HTTP 503" },
    eu_ok: allocation("eu_ok", { status: "active", grantedUsdMicros: 1n, spentUsdMicros: 0n, availableUsdMicros: 1n }),
  });
  const kinds = (await listTenantPayers(TENANT, PAGE, d)).items.map((payer) => payer.balance.kind);
  assert.deepEqual(kinds, ["unavailable", "unavailable", "ok"]);
});

test("an allocation whose amounts the provider could not report keeps its status and no amounts", async () => {
  const { deps: d } = deps([route("u1")], { eu_u1: allocation("eu_u1", null) });
  const [payer] = (await listTenantPayers(TENANT, PAGE, d)).items;
  assert.deepEqual(payer.balance, { kind: "unknown", status: "active" });
});

test("a route written before a rebind is read in the tenant it names, and flagged", async () => {
  const { deps: d, asked } = deps([route("u1", { tenantId: "t_before" })], {
    eu_u1: allocation("eu_u1", { status: "active", grantedUsdMicros: 1n, spentUsdMicros: 0n, availableUsdMicros: 1n }),
  });
  const [payer] = (await listTenantPayers(TENANT, PAGE, d)).items;
  assert.equal(payer.inFormerTenant, true);
  assert.deepEqual(asked, ["t_before/eu_u1"]);
});
