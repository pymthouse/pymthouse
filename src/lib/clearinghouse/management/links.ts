/**
 * Where the management views live (docs/design-management-ui.md §4): the plane is part of the path, and
 * each table of the detail page pages on its own parameter. No server imports.
 */
import type { Plane } from "@/lib/clearinghouse/management/plane";
import type { TenantDetailQuery } from "@/lib/clearinghouse/management/tenant-detail";

export const ADMIN_TENANTS_PATH = "/admin/tenants";

/** The operator's page for one plane of one app. */
export function adminTenantPath(appId: string, plane: Plane): string {
  return `${ADMIN_TENANTS_PATH}/${encodeURIComponent(appId)}/${plane}`;
}

/** The grant owner's page for one plane of their app. */
export function ownerTenantPath(appId: string, plane: Plane): string {
  return `/apps/${encodeURIComponent(appId)}/clearinghouse/${plane}`;
}

/** The operator's tenant list at a page of a search. */
export function adminTenantListPath(query: { q: string; page: number }): string {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.page > 1) params.set("page", String(query.page));
  const qs = params.toString();
  return qs ? `${ADMIN_TENANTS_PATH}?${qs}` : ADMIN_TENANTS_PATH;
}

/** A detail page at the given table pages; the first page of a table is left out of the URL. */
export function tenantDetailHref(path: string, query: TenantDetailQuery): string {
  const params = new URLSearchParams();
  if (query.payersPage > 1) params.set("payers", String(query.payersPage));
  if (query.paymentsPage > 1) params.set("payments", String(query.paymentsPage));
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}
