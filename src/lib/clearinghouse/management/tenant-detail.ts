/**
 * One tenant as the management views show it (docs/design-management-ui.md §4): its grant, one page of
 * its payers and one page of the payments that funded it. The admin's tenant page and the grant owner's
 * page read the same thing here, so they cannot drift; who may see it is decided by the page, before.
 */
import { pageNumber } from "@/lib/clearinghouse/management/paging";
import {
  HISTORY_DEFAULT_PAGE_SIZE,
  listTenantPayments,
  type HistoryPage,
  type PaymentHistory,
} from "@/lib/clearinghouse/management/payment-history";
import {
  listTenantPayers,
  PAYER_LIST_DEFAULT_PAGE_SIZE,
  type PayerPage,
  type TenantPayerList,
} from "@/lib/clearinghouse/management/payers";
import { PLANES, type Plane } from "@/lib/clearinghouse/management/plane";
import { readTenantGrant, type TenantGrantRead } from "@/lib/clearinghouse/management/tenant-grant";
import { findAppTenants, type ManagedTenant } from "@/lib/clearinghouse/management/tenants";
import { m4Client } from "@/lib/clearinghouse/m4-client";

/** The detail page's own URL parameters: each table pages on its own. */
export type TenantDetailParams = { payers?: string | string[]; payments?: string | string[] };
export type TenantDetailQuery = { payersPage: number; paymentsPage: number };

export function parseTenantDetailQuery(params: TenantDetailParams): TenantDetailQuery {
  return { payersPage: pageNumber(params.payers), paymentsPage: pageNumber(params.payments) };
}

export type TenantDetail = {
  tenant: ManagedTenant;
  grant: TenantGrantRead;
  payers: TenantPayerList;
  payments: PaymentHistory;
};

export type TenantDetailDeps = {
  grant: (tenantId: string) => Promise<TenantGrantRead>;
  payers: (tenant: ManagedTenant, page: PayerPage) => Promise<TenantPayerList>;
  payments: (tenantId: string, page: HistoryPage) => Promise<PaymentHistory>;
};

export const defaultTenantDetailDeps: TenantDetailDeps = {
  grant: (tenantId) => readTenantGrant(tenantId, { m4: m4Client, deadlineMs: 4_000 }),
  payers: (tenant, page) => listTenantPayers(tenant, page),
  payments: listTenantPayments,
};

/** The three reads together; each clearinghouse read has its own deadline, so the page's wait is bounded. */
export async function readTenantDetail(
  tenant: ManagedTenant,
  query: TenantDetailQuery,
  deps: TenantDetailDeps = defaultTenantDetailDeps,
): Promise<TenantDetail> {
  const [grant, payers, payments] = await Promise.all([
    deps.grant(tenant.tenantId),
    deps.payers(tenant, { page: query.payersPage, pageSize: PAYER_LIST_DEFAULT_PAGE_SIZE }),
    deps.payments(tenant.tenantId, { page: query.paymentsPage, pageSize: HISTORY_DEFAULT_PAGE_SIZE }),
  ]);
  return { tenant, grant, payers, payments };
}

/** One app's tenants as a plane toggle needs them: the planes it has, and the tenant of the one asked for. */
export type AppPlanes = { available: Plane[]; tenant: ManagedTenant | null };

export async function readAppPlanes(
  appId: string,
  plane: Plane,
  tenantsOf: typeof findAppTenants = findAppTenants,
): Promise<AppPlanes> {
  const tenants = await tenantsOf(appId);
  return { available: PLANES.filter((p) => tenants[p]), tenant: tenants[plane] ?? null };
}

/**
 * The plane a view of an app opens on (§4.3): the one the app bills on now, else one it has a tenant on,
 * else sandbox, where a new app starts.
 */
export async function defaultPlane(appId: string, tenantsOf: typeof findAppTenants = findAppTenants): Promise<Plane> {
  const tenants = await tenantsOf(appId);
  const active = PLANES.find((p) => tenants[p]?.isActivePlane);
  return active ?? PLANES.find((p) => tenants[p]) ?? "sandbox";
}
