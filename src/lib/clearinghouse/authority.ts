/**
 * Which ledger holds an app's prepaid balance: `developer_apps.balance_authority`.
 *
 * This is the single accessor. Checkout pins the answer into Stripe metadata
 * (`pymthouse_credit_authority`) at payment creation, so flipping an app later
 * never redirects a payment already in flight. Hot paths (signer gate, mint)
 * read through a short TTL cache; a lookup failure throws so callers fail
 * closed rather than charging a card.
 */
import { and, eq, or } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appBillingConfig,
  appClearinghouseTenants,
  developerApps,
  oidcClients,
  type BalanceAuthority,
} from "@/db/schema";
import { createAsyncTtlCache, resolveCacheTtlSeconds } from "@/lib/async-ttl-cache";

export type { BalanceAuthority } from "@/db/schema";

export type AppBalanceBinding = {
  appId: string;
  ownerId: string;
  authority: BalanceAuthority;
  /**
   * The app's M4 tenant (= grant id) for each Stripe plane, operated by its owner;
   * null until the app first needs one (docs/adr-app-tenants.md). A payment only
   * ever funds its own plane's tenant.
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

/**
 * The Stripe plane an app bills on (`app_billing_config.stripe_livemode`), which picks the app's tenant
 * for its payers; null when the app has no billing configuration yet.
 */
export async function loadAppLivemode(appId: string): Promise<boolean | null> {
  const [row] = await db
    .select({ livemode: appBillingConfig.stripeLivemode })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, appId))
    .limit(1);
  return row ? row.livemode : null;
}

/** The tenant a payment on this plane funds, or null when the plane is unbound. */
export function tenantForPlane(binding: AppBalanceBinding, livemode: boolean): string | null {
  return livemode ? binding.m4Tenants.live : binding.m4Tenants.sandbox;
}

type BindingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The tenant the app's plane is bound to now, or null when it is unbound, read under
 * a share lock on the binding row: a rebind (setAppBalanceBinding) waits until `tx`
 * ends, so a write made in `tx` against this tenant cannot interleave with one.
 */
export async function lockPlaneTenant(tx: BindingTx, appId: string, livemode: boolean): Promise<string | null> {
  const [row] = await tx
    .select({ tenantId: appClearinghouseTenants.tenantId })
    .from(appClearinghouseTenants)
    .where(and(eq(appClearinghouseTenants.appId, appId), eq(appClearinghouseTenants.livemode, livemode)))
    .limit(1)
    .for("share");
  return row?.tenantId ?? null;
}

/** Caches the authority only: tenants are always read from the database (loadAppBalanceBinding). */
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
  const owned = await db
    .select({ livemode: appClearinghouseTenants.livemode, tenantId: appClearinghouseTenants.tenantId })
    .from(appClearinghouseTenants)
    .where(eq(appClearinghouseTenants.appId, row.appId));
  return {
    appId: row.appId,
    ownerId: row.ownerId,
    authority: normalizeAuthority(row.authority),
    m4Tenants: {
      live: owned.find((t) => t.livemode)?.tenantId ?? null,
      sandbox: owned.find((t) => !t.livemode)?.tenantId ?? null,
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
  /** `refused` names what was refused and why; by default, an OpenMeter credit grant. */
  constructor(appOrClientId: string, refused?: string) {
    super(
      `App ${appOrClientId} keeps its prepaid balance in the M4 clearinghouse; ` +
        (refused ?? "OpenMeter credit grants would not be spendable there"),
    );
  }
}

/**
 * Guard for legacy OpenMeter money-in paths: admin grants, the on-ramp, and plan checkouts and changes,
 * which an app on the clearinghouse no longer takes (its users top up their allocations instead).
 */
export async function assertOpenMeterBalanceApp(appOrClientId: string, refused?: string): Promise<void> {
  if (await isM4BalanceApp(appOrClientId)) {
    throw new M4BalanceAppError(appOrClientId, refused);
  }
}

/**
 * Admin-only: bind the app's Stripe planes to existing M4 tenants and/or switch its
 * balance authority. Only this app changes: each app has its own tenant. Used by
 * scripts/clearinghouse-bind-app-tenant.ts; a tenant an app first needs is otherwise
 * made for it (app-tenants.ts).
 */
export async function setAppBalanceBinding(
  appId: string,
  change: { live?: string | null; sandbox?: string | null; authority?: BalanceAuthority },
): Promise<AppBalanceBinding> {
  // Both planes and the authority change together, or none does.
  await db.transaction(async (tx) => {
    const [app] = await tx
      .select({ id: developerApps.id })
      .from(developerApps)
      .where(eq(developerApps.id, appId))
      .limit(1);
    if (!app) throw new Error(`App not found: ${appId}`);
    for (const [livemode, tenant] of [[true, change.live], [false, change.sandbox]] as const) {
      if (tenant === undefined) continue;
      const plane = and(eq(appClearinghouseTenants.appId, appId), eq(appClearinghouseTenants.livemode, livemode));
      const tenantId = tenant?.trim() || null;
      if (!tenantId) {
        await tx.delete(appClearinghouseTenants).where(plane);
        continue;
      }
      await tx
        .insert(appClearinghouseTenants)
        .values({ appId, livemode, tenantId })
        .onConflictDoUpdate({
          target: [appClearinghouseTenants.appId, appClearinghouseTenants.livemode],
          set: { tenantId, routerRegisteredAt: null, updatedAt: new Date() },
        });
    }
    if (change.authority !== undefined) {
      await tx
        .update(developerApps)
        .set({ balanceAuthority: change.authority, updatedAt: new Date().toISOString() })
        .where(eq(developerApps.id, appId));
    }
  });
  cache.delete(appId);
  const binding = await loadAppBalanceBinding(appId);
  if (!binding) throw new Error(`App not found: ${appId}`);
  return binding;
}
