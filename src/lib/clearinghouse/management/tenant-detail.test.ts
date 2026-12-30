import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultPlane,
  parseTenantDetailQuery,
  readAppPlanes,
  readTenantDetail,
  type TenantDetailDeps,
} from "@/lib/clearinghouse/management/tenant-detail";
import type { ManagedTenant } from "@/lib/clearinghouse/management/tenants";

function tenant(livemode: boolean, over: Partial<ManagedTenant> = {}): ManagedTenant {
  return {
    appId: "app_demo",
    appName: "Demo",
    ownerId: "u_owner",
    ownerEmail: "owner@example.com",
    livemode,
    tenantId: livemode ? "t_live" : "t_sandbox",
    routerRegisteredAt: null,
    balanceAuthority: "m4",
    isPlatformDefault: false,
    isActivePlane: null,
    ...over,
  };
}

test("each table's page comes from its own parameter, and an unreadable one is the first page", () => {
  assert.deepEqual(parseTenantDetailQuery({}), { payersPage: 1, paymentsPage: 1 });
  assert.deepEqual(parseTenantDetailQuery({ payers: "3", payments: ["2", "9"] }), { payersPage: 3, paymentsPage: 2 });
  assert.deepEqual(parseTenantDetailQuery({ payers: "-1", payments: "x" }), { payersPage: 1, paymentsPage: 1 });
});

test("the detail reads the grant, payers and payments of the one tenant, each on its own page", async () => {
  const asked: string[] = [];
  const deps: TenantDetailDeps = {
    grant: async (tenantId) => {
      asked.push(`grant:${tenantId}`);
      return { kind: "unavailable", detail: "late" };
    },
    payers: async (t, page) => {
      asked.push(`payers:${t.appId}:${t.livemode}:${page.page}`);
      return { items: [], total: 0, ...page };
    },
    payments: async (tenantId, page) => {
      asked.push(`payments:${tenantId}:${page.page}`);
      return { items: [], total: 0, ...page };
    },
  };
  const sandbox = tenant(false);
  const detail = await readTenantDetail(sandbox, { payersPage: 2, paymentsPage: 4 }, deps);
  assert.deepEqual(asked.sort(), ["grant:t_sandbox", "payers:app_demo:false:2", "payments:t_sandbox:4"]);
  assert.equal(detail.tenant, sandbox);
  assert.equal(detail.grant.kind, "unavailable");
});

test("an app's planes are the ones it has a tenant on, live first", async () => {
  const both = async () => ({ sandbox: tenant(false), live: tenant(true) });
  assert.deepEqual(await readAppPlanes("app_demo", "live", both), { available: ["live", "sandbox"], tenant: tenant(true) });
  const sandboxOnly = async () => ({ sandbox: tenant(false) });
  assert.deepEqual(await readAppPlanes("app_demo", "live", sandboxOnly), { available: ["sandbox"], tenant: null });
});

test("a view opens on the plane the app bills on, else one it has, else sandbox", async () => {
  const billsOnSandbox = async () => ({
    live: tenant(true, { isActivePlane: false }),
    sandbox: tenant(false, { isActivePlane: true }),
  });
  assert.equal(await defaultPlane("app_demo", billsOnSandbox), "sandbox");
  assert.equal(await defaultPlane("app_demo", async () => ({ live: tenant(true) })), "live");
  assert.equal(await defaultPlane("app_demo", async () => ({})), "sandbox");
});
