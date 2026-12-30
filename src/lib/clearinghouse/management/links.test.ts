import assert from "node:assert/strict";
import test from "node:test";

import {
  adminTenantListPath,
  adminTenantPath,
  ownerTenantPath,
  tenantDetailHref,
} from "@/lib/clearinghouse/management/links";

test("a tenant's pages name the app and the plane in the path", () => {
  assert.equal(adminTenantPath("app_1", "live"), "/admin/tenants/app_1/live");
  assert.equal(ownerTenantPath("app/1", "sandbox"), "/apps/app%2F1/clearinghouse/sandbox");
});

test("a table's first page is left out of the URL and the other table's page is kept", () => {
  assert.equal(tenantDetailHref("/x", { payersPage: 1, paymentsPage: 1 }), "/x");
  assert.equal(tenantDetailHref("/x", { payersPage: 3, paymentsPage: 2 }), "/x?payers=3&payments=2");
});

test("the list keeps its search across pages", () => {
  assert.equal(adminTenantListPath({ q: "", page: 1 }), "/admin/tenants");
  assert.equal(adminTenantListPath({ q: "demo app", page: 2 }), "/admin/tenants?q=demo+app&page=2");
});
