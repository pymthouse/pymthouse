/**
 * The M4 tenant (= grant) of an app, per Stripe plane (docs/adr-app-tenants.md). The app's
 * owner operates it, and the allocations of the app's users live under it. An owner's own
 * usage is paid from their builder allocation in the platform default app's tenant
 * (src/lib/clearinghouse/builder-account.ts), which is that app's tenant like any other.
 *
 * `ensureAppTenant` returns the app's tenant for a plane, onboarding it with a $0 grant the
 * first time, and registers it with the worker that runs the owner's jobs (src/lib/workers),
 * so that worker pays for the app's users. The steps are durable and repeatable:
 *
 * 1. Onboard at the clearinghouse under a reference fixed by app and plane, so a repeat
 *    after a crash answers the same tenant.
 * 2. Record the tenant before anything else, so it is never onboarded twice.
 * 3. Register it with the worker. The first admin key comes only with the first
 *    onboarding answer; when that was lost, a new tenant admin key is issued. A
 *    tenant the worker already serves (its own, or one registered before) needs none.
 *
 * A worker that cannot be reached, or none at all, leaves the tenant unregistered and
 * is tried again on the next call: payments into the tenant still work, and only jobs
 * wait.
 */
import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { db } from "@/db/index";
import { appClearinghouseTenants as tenants } from "@/db/schema";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { resolveWorker } from "@/lib/workers/resolve-worker";
import type { WorkerAdminPort, WorkerResolver } from "@/lib/workers/types";

/** The app a tenant is for, and its owner: the tenant's operator, whose worker serves it. */
export type TenantApp = { appId: string; ownerId: string };

/** A tenant as stored: one per app and plane. */
export type AppTenantRow = {
  appId: string;
  livemode: boolean;
  tenantId: string;
  routerRegisteredAt: Date | null;
};

/** A tenant with the app's current owner, who operates it. */
export type AppTenant = AppTenantRow & { ownerId: string };

export type AppTenantRepository = {
  find(appId: string, livemode: boolean): Promise<AppTenantRow | null>;
  /** Insert, or return the row another caller inserted first. */
  insert(row: { appId: string; livemode: boolean; tenantId: string }): Promise<AppTenantRow>;
  /** Mark the row registered, unless the plane was rebound to another tenant meanwhile. */
  markRegistered(row: AppTenantRow, at: Date): Promise<void>;
};

export type AppTenantDeps = {
  repository: AppTenantRepository;
  m4: Pick<M4Port, "onboardTenant" | "issueTenantAdminKey">;
  /** The worker that runs the owner's jobs on the plane: it allots the app's payers. */
  worker: WorkerResolver;
  newRef: () => string;
  now: () => Date;
};

export class AppTenantError extends Error {
  readonly status = 503;
  constructor(
    readonly code: "clearinghouse_unavailable",
    message: string,
  ) {
    super(message);
  }
}

function samePlaneTenant(row: AppTenantRow) {
  return and(eq(tenants.appId, row.appId), eq(tenants.livemode, row.livemode), eq(tenants.tenantId, row.tenantId));
}

export const drizzleAppTenants: AppTenantRepository = {
  async find(appId, livemode) {
    const [row] = await db
      .select({
        appId: tenants.appId,
        livemode: tenants.livemode,
        tenantId: tenants.tenantId,
        routerRegisteredAt: tenants.routerRegisteredAt,
      })
      .from(tenants)
      .where(and(eq(tenants.appId, appId), eq(tenants.livemode, livemode)))
      .limit(1);
    return row ?? null;
  },
  async insert(row) {
    await db.insert(tenants).values(row).onConflictDoNothing();
    const found = await drizzleAppTenants.find(row.appId, row.livemode);
    if (!found) throw new Error("app tenant insert conflicted with a tenant id another app holds");
    return found;
  },
  async markRegistered(row, at) {
    await db
      .update(tenants)
      .set({ routerRegisteredAt: at, updatedAt: at })
      .where(and(samePlaneTenant(row), isNull(tenants.routerRegisteredAt)));
  },
};

export function defaultAppTenantDeps(): AppTenantDeps {
  return {
    repository: drizzleAppTenants,
    m4: m4Client,
    worker: resolveWorker,
    newRef: randomUUID,
    now: () => new Date(),
  };
}

function plane(livemode: boolean): "live" | "sandbox" {
  return livemode ? "live" : "sandbox";
}

/** The app's tenant for the plane, onboarded and registered with its worker as needed. */
export async function ensureAppTenant(
  app: TenantApp,
  livemode: boolean,
  deps: AppTenantDeps = defaultAppTenantDeps(),
): Promise<AppTenant> {
  let row = await deps.repository.find(app.appId, livemode);
  let firstKey: string | null = null;
  if (!row) {
    const onboarded = await deps.m4.onboardTenant(
      `app ${app.appId} (${plane(livemode)})`,
      `app-tenant:v1:${plane(livemode)}:${app.appId}`,
    );
    if (onboarded.kind !== "applied") {
      throw new AppTenantError("clearinghouse_unavailable", `The app's M4 tenant could not be made: ${onboarded.detail}`);
    }
    row = await deps.repository.insert({ appId: app.appId, livemode, tenantId: onboarded.value.tenantId });
    firstKey = onboarded.value.adminKey;
  }
  const tenant: AppTenant = { ...row, ownerId: app.ownerId };
  if (tenant.routerRegisteredAt) return tenant;
  const worker = await deps.worker(app.ownerId, livemode);
  if (!worker) return tenant;
  return { ...tenant, routerRegisteredAt: await registerWithWorker(tenant, firstKey, worker.admin, deps) };
}

/**
 * The admin port of the worker that serves the tenant. Refuses as unavailable (503)
 * while there is no worker, or the tenant is not registered with it yet.
 */
export async function registeredWorkerAdmin(tenant: AppTenant, deps: AppTenantDeps): Promise<WorkerAdminPort> {
  const worker = await deps.worker(tenant.ownerId, tenant.livemode);
  if (!worker || !tenant.routerRegisteredAt) {
    throw new AppTenantError("clearinghouse_unavailable", "The app's tenant is not registered with a worker yet");
  }
  return worker.admin;
}

async function registerWithWorker(
  row: AppTenantRow,
  firstKey: string | null,
  worker: WorkerAdminPort,
  deps: AppTenantDeps,
): Promise<Date | null> {
  const served = await worker.served();
  if (served.kind !== "applied") {
    // Unknown whether the worker serves it: issue no key until a lookup says it does not.
    console.warn(`[app-tenants] the worker's served tenants are unreadable: ${sanitizeForLog(served.detail)}`);
    return null;
  }
  if (served.value.some((t) => t.tenantId === row.tenantId)) {
    const at = deps.now();
    await deps.repository.markRegistered(row, at);
    return at;
  }
  let key = firstKey;
  if (!key) {
    const issued = await deps.m4.issueTenantAdminKey(row.tenantId, `app-tenant-key:v1:${row.tenantId}:${deps.newRef()}`);
    if (issued.kind !== "applied") {
      console.warn(`[app-tenants] no admin key for tenant ${sanitizeForLog(row.tenantId)}: ${sanitizeForLog(issued.detail)}`);
      return null;
    }
    key = issued.value;
  }
  const registered = await worker.register(row.tenantId, key);
  if (registered.kind !== "applied") {
    console.warn(
      `[app-tenants] the worker did not register tenant ${sanitizeForLog(row.tenantId)}: ${sanitizeForLog(registered.detail)}`,
    );
    return null;
  }
  const at = deps.now();
  await deps.repository.markRegistered(row, at);
  return at;
}
