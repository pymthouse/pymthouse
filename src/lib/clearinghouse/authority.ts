/**
 * Which ledger holds an app's prepaid balance: `developer_apps.balance_authority`.
 *
 * This is the single accessor. Checkout pins the answer into Stripe metadata
 * (`pymthouse_credit_authority`) at payment creation, so flipping an app later
 * never redirects a payment already in flight. Hot paths (signer gate, mint)
 * read through a short TTL cache; a lookup failure throws so callers fail
 * closed rather than charging a card.
 */
import { eq, or } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps, oidcClients, type BalanceAuthority } from "@/db/schema";
import { createAsyncTtlCache, resolveCacheTtlSeconds } from "@/lib/async-ttl-cache";

export type { BalanceAuthority } from "@/db/schema";

export type AppBalanceBinding = {
  appId: string;
  ownerId: string;
  authority: BalanceAuthority;
  /**
   * M4 tenant (= grant id) each Stripe plane funds; null until an admin binds
   * that plane. A payment only ever funds its own plane's tenant.
   */
  m4Tenants: { live: string | null; sandbox: string | null };
};

/**
 * Why a payment pinned to `pinnedTenant` must not be funded now, or null when
 * it may: its plane has no tenant, or an admin rebound the plane since the
 * payment was created. Either way a person decides.
 */
export function planeTenancyHold(binding: AppBalanceBinding | null, livemode: boolean, pinnedTenant: string): string | null {
  const planeTenant = binding ? tenantForPlane(binding, livemode) : null;
  if (!planeTenant) return "tenant_unbound_for_plane";
  return planeTenant === pinnedTenant ? null : "tenant_rebound";
}

/** The tenant a payment on this plane funds, or null when the plane is unbound. */
export function tenantForPlane(binding: AppBalanceBinding, livemode: boolean): string | null {
  return livemode ? binding.m4Tenants.live : binding.m4Tenants.sandbox;
}

const cache = createAsyncTtlCache<AppBalanceBinding | null>({
  ttlSeconds: resolveCacheTtlSeconds("CLEARINGHOUSE_AUTHORITY_CACHE_TTL_SECONDS", 30),
});

type AuthorityLookup = (appOrClientId: string) => Promise<BalanceAuthority>;
let authorityForTests: AuthorityLookup | null = null;

/** Test-only seam so gate/mint unit tests need no database. */
export function __setBalanceAuthorityForTests(fn: AuthorityLookup | null): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__setBalanceAuthorityForTests is only available in test");
  }
  authorityForTests = fn;
}

function normalizeAuthority(value: string | null | undefined): BalanceAuthority {
  return value === "m4" ? "m4" : "openmeter";
}

/** Resolve by developer app id, public `app_…` client id or the app's M2M client id. */
export async function loadAppBalanceBinding(appOrClientId: string): Promise<AppBalanceBinding | null> {
  const key = appOrClientId.trim();
  if (!key) return null;
  const columns = {
    appId: developerApps.id,
    ownerId: developerApps.ownerId,
    authority: developerApps.balanceAuthority,
    m4TenantIdLive: developerApps.m4TenantIdLive,
    m4TenantIdSandbox: developerApps.m4TenantIdSandbox,
  };
  const [byClient] = await db
    .select(columns)
    .from(developerApps)
    .innerJoin(
      oidcClients,
      or(eq(developerApps.oidcClientId, oidcClients.id), eq(developerApps.m2mOidcClientId, oidcClients.id)),
    )
    .where(eq(oidcClients.clientId, key))
    .limit(1);
  const [row] = byClient
    ? [byClient]
    : await db.select(columns).from(developerApps).where(eq(developerApps.id, key)).limit(1);
  if (!row) return null;
  return {
    appId: row.appId,
    ownerId: row.ownerId,
    authority: normalizeAuthority(row.authority),
    m4Tenants: {
      live: row.m4TenantIdLive?.trim() || null,
      sandbox: row.m4TenantIdSandbox?.trim() || null,
    },
  };
}

/** Cached authority for hot paths. Unknown apps read as `openmeter` (legacy). */
export async function getAppBalanceAuthority(appOrClientId: string): Promise<BalanceAuthority> {
  if (authorityForTests) return authorityForTests(appOrClientId);
  const binding = await cache.get(appOrClientId.trim(), () => loadAppBalanceBinding(appOrClientId));
  return binding?.authority ?? "openmeter";
}

export async function isM4BalanceApp(appOrClientId: string): Promise<boolean> {
  return (await getAppBalanceAuthority(appOrClientId)) === "m4";
}

/** A legacy OpenMeter credit path was asked to fund an app whose balance lives in M4. */
export class M4BalanceAppError extends Error {
  readonly code = "m4_balance_authority";
  constructor(appOrClientId: string) {
    super(
      `App ${appOrClientId} keeps its prepaid balance in the M4 clearinghouse; ` +
        "OpenMeter credit grants would not be spendable there",
    );
  }
}

/** Guard for legacy grant paths (admin grants, on-ramp settlement). */
export async function assertOpenMeterBalanceApp(appOrClientId: string): Promise<void> {
  if (await isM4BalanceApp(appOrClientId)) {
    throw new M4BalanceAppError(appOrClientId);
  }
}

/**
 * Admin-only: bind an app's Stripe planes to M4 tenants and/or switch its
 * balance authority. The schema refuses `m4` with no plane bound. Used by
 * scripts/clearinghouse-bind-app-tenant.ts.
 */
export async function setAppBalanceBinding(
  appId: string,
  change: { live?: string | null; sandbox?: string | null; authority?: BalanceAuthority },
): Promise<AppBalanceBinding> {
  const set: Partial<typeof developerApps.$inferInsert> = { updatedAt: new Date().toISOString() };
  if (change.live !== undefined) set.m4TenantIdLive = change.live?.trim() || null;
  if (change.sandbox !== undefined) set.m4TenantIdSandbox = change.sandbox?.trim() || null;
  if (change.authority !== undefined) set.balanceAuthority = change.authority;
  await db.update(developerApps).set(set).where(eq(developerApps.id, appId));
  cache.delete(appId);
  const binding = await loadAppBalanceBinding(appId);
  if (!binding) throw new Error(`App not found: ${appId}`);
  return binding;
}
