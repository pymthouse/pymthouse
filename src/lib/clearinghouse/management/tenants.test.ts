import assert from "node:assert/strict";
import test from "node:test";

import { parseTenantListQuery, TENANT_LIST_DEFAULT_PAGE_SIZE, TENANT_LIST_MAX_PAGE_SIZE } from "@/lib/clearinghouse/management/tenants";

test("an empty or unreadable query is the first page at the default size", () => {
  const first = { q: "", page: 1, pageSize: TENANT_LIST_DEFAULT_PAGE_SIZE };
  assert.deepEqual(parseTenantListQuery({}), first);
  assert.deepEqual(parseTenantListQuery({ q: null, page: "0", pageSize: "-5" }), first);
  assert.deepEqual(parseTenantListQuery({ page: "abc", pageSize: "" }), first);
});

test("the search text is trimmed and the page size is capped", () => {
  assert.deepEqual(parseTenantListQuery({ q: "  demo  ", page: "3", pageSize: "5000" }), {
    q: "demo",
    page: 3,
    pageSize: TENANT_LIST_MAX_PAGE_SIZE,
  });
});
