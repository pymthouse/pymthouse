/**
 * The tenants the management views address (docs/design-management-ui.md §4.1): one row per plane of one
 * app, from PymtHouse's own `app_clearinghouse_tenants`. The list costs no clearinghouse call; balances are
 * read on the detail page.
 *
 * A tenant is always named by app and plane, never by a tenant id from a request. Who may see it is
 * decided by the caller, before any read here.
 */
import { and, asc, desc, eq, ilike, or, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, appClearinghouseTenants, developerApps, users } from "@/db/schema";

export type ManagedTenant = {
  appId: string;
  appName: string;
  ownerId: string;
  ownerEmail: string | null;
  livemode: boolean;
  tenantId: string;
  /** When the tenant was registered with its owner's worker; null until it is. */
  routerRegisteredAt: Date | null;
  balanceAuthority: string;
  /** The platform default app's tenant holds builders' own accounts and the platform promo. */
  isPlatformDefault: boolean;
  /** Whether this plane is the one the app bills on now; null for an app with no billing configuration. */
  isActivePlane: boolean | null;
};

export const TENANT_LIST_DEFAULT_PAGE_SIZE = 25;
export const TENANT_LIST_MAX_PAGE_SIZE = 100;

export type TenantListQuery = { q: string; page: number; pageSize: number };
export type TenantListResult = { items: ManagedTenant[]; total: number; page: number; pageSize: number };

function positiveInt(raw: string | null | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/** The list's query from URL parameters; anything unreadable falls back to the first page. */
export function parseTenantListQuery(params: { q?: string | null; page?: string | null; pageSize?: string | null }): TenantListQuery {
  return {
    q: (params.q ?? "").trim().slice(0, 200),
    page: positiveInt(params.page, 1, Number.MAX_SAFE_INTEGER),
    pageSize: positiveInt(params.pageSize, TENANT_LIST_DEFAULT_PAGE_SIZE, TENANT_LIST_MAX_PAGE_SIZE),
  };
}

/** `%` and `_` in what was typed are matched as themselves. */
function containsPattern(q: string): string {
  return `%${q.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function searchFilter(q: string) {
  if (!q) return undefined;
  const pattern = containsPattern(q);
  return or(
    ilike(developerApps.name, pattern),
    ilike(users.email, pattern),
    eq(developerApps.id, q),
    eq(appClearinghouseTenants.tenantId, q),
    eq(users.id, q),
  );
}

const columns = {
  appId: developerApps.id,
  appName: developerApps.name,
  ownerId: developerApps.ownerId,
  ownerEmail: users.email,
  livemode: appClearinghouseTenants.livemode,
  tenantId: appClearinghouseTenants.tenantId,
  routerRegisteredAt: appClearinghouseTenants.routerRegisteredAt,
  balanceAuthority: developerApps.balanceAuthority,
  isPlatformDefault: developerApps.isPlatformDefault,
  activeLivemode: appBillingConfig.stripeLivemode,
};

function tenantRows() {
  return db
    .select(columns)
    .from(appClearinghouseTenants)
    .innerJoin(developerApps, eq(developerApps.id, appClearinghouseTenants.appId))
    .innerJoin(users, eq(users.id, developerApps.ownerId))
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id));
}

type Row = Awaited<ReturnType<typeof tenantRows>>[number];

function fromRow(row: Row): ManagedTenant {
  return {
    appId: row.appId,
    appName: row.appName,
    ownerId: row.ownerId,
    ownerEmail: row.ownerEmail,
    livemode: row.livemode,
    tenantId: row.tenantId,
    routerRegisteredAt: row.routerRegisteredAt,
    balanceAuthority: row.balanceAuthority,
    isPlatformDefault: row.isPlatformDefault === 1,
    isActivePlane: row.activeLivemode === null ? null : row.activeLivemode === row.livemode,
  };
}

/** Every tenant, the platform default app's first, then by app name, live before sandbox. */
export async function listManagedTenants(query: TenantListQuery): Promise<TenantListResult> {
  const filter = searchFilter(query.q);
  const [items, [counted]] = await Promise.all([
    tenantRows()
      .where(filter)
      .orderBy(
        desc(developerApps.isPlatformDefault),
        asc(developerApps.name),
        asc(developerApps.id),
        desc(appClearinghouseTenants.livemode),
      )
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(appClearinghouseTenants)
      .innerJoin(developerApps, eq(developerApps.id, appClearinghouseTenants.appId))
      .innerJoin(users, eq(users.id, developerApps.ownerId))
      .where(filter),
  ]);
  return { items: items.map(fromRow), total: counted?.total ?? 0, page: query.page, pageSize: query.pageSize };
}

/** The tenant of one plane of one app, or null when the app has none on that plane. */
export async function findManagedTenant(appId: string, livemode: boolean): Promise<ManagedTenant | null> {
  const [row] = await tenantRows()
    .where(and(eq(appClearinghouseTenants.appId, appId), eq(appClearinghouseTenants.livemode, livemode)))
    .limit(1);
  return row ? fromRow(row) : null;
}
