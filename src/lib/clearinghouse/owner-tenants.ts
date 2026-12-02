/**
 * The M4 tenant (= grant) of an app owner, per Stripe plane (docs/adr-owner-tenants.md).
 *
 * `ensureOwnerTenant` returns the owner's tenant for a plane, onboarding it with a $0
 * grant the first time, and registers it with the router so the router pays for the
 * owner's users. The steps are durable and repeatable:
 *
 * 1. Onboard at the clearinghouse under a reference fixed by owner and plane, so a
 *    repeat after a crash answers the same tenant.
 * 2. Record the tenant before anything else, so it is never onboarded twice.
 * 3. Register it with the router. The first admin key comes only with the first
 *    onboarding answer; when that was lost, a new tenant admin key is issued. A
 *    tenant the router already serves (its own, or one registered before) needs none.
 *
 * A router that cannot be reached leaves the tenant unregistered and is tried again
 * on the next call: payments into the tenant still work, and only jobs wait.
 *
 * `ensureOwnerAllocation` then allots the owner's own actor through the router, once
 * per tenant, and records the allocation.
 */
import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { db } from "@/db/index";
import { ownerClearinghouseTenants as tenants } from "@/db/schema";
import { allotmentRef, ownerActorId } from "@/lib/clearinghouse/actors";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";
import { routerAdmin, routerAdminConfigured, type RouterAdminPort } from "@/lib/clearinghouse/router-admin";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export type OwnerTenant = {
  ownerId: string;
  livemode: boolean;
  tenantId: string;
  routerRegisteredAt: Date | null;
  ownerAllocationId: string | null;
};

export type OwnerTenantRepository = {
  find(ownerId: string, livemode: boolean): Promise<OwnerTenant | null>;
  /** Insert, or return the row another caller inserted first. */
  insert(row: { ownerId: string; livemode: boolean; tenantId: string }): Promise<OwnerTenant>;
  /** Mark the row registered, unless the plane was rebound to another tenant meanwhile. */
  markRegistered(row: OwnerTenant, at: Date): Promise<void>;
  /** Record the owner's allocation, unless the plane was rebound to another tenant meanwhile. */
  saveOwnerAllocation(row: OwnerTenant, allocationId: string, at: Date): Promise<void>;
};

export type OwnerTenantDeps = {
  repository: OwnerTenantRepository;
  m4: Pick<M4Port, "onboardTenant" | "issueTenantAdminKey">;
  router: RouterAdminPort | null;
  newRef: () => string;
  now: () => Date;
};

export class OwnerTenantError extends Error {
  readonly status = 503;
  constructor(
    readonly code: "clearinghouse_unavailable",
    message: string,
  ) {
    super(message);
  }
}

export const drizzleOwnerTenants: OwnerTenantRepository = {
  async find(ownerId, livemode) {
    const [row] = await db
      .select()
      .from(tenants)
      .where(and(eq(tenants.ownerId, ownerId), eq(tenants.livemode, livemode)))
      .limit(1);
    return row ?? null;
  },
  async insert(row) {
    const [inserted] = await db.insert(tenants).values(row).onConflictDoNothing().returning();
    if (inserted) return inserted;
    const found = await drizzleOwnerTenants.find(row.ownerId, row.livemode);
    if (!found) throw new Error("owner tenant insert conflicted with a tenant id another owner holds");
    return found;
  },
  async markRegistered(row, at) {
    await db
      .update(tenants)
      .set({ routerRegisteredAt: at, updatedAt: at })
      .where(
        and(
          eq(tenants.ownerId, row.ownerId),
          eq(tenants.livemode, row.livemode),
          eq(tenants.tenantId, row.tenantId),
          isNull(tenants.routerRegisteredAt),
        ),
      );
  },
  async saveOwnerAllocation(row, allocationId, at) {
    await db
      .update(tenants)
      .set({ ownerAllocationId: allocationId, updatedAt: at })
      .where(
        and(eq(tenants.ownerId, row.ownerId), eq(tenants.livemode, row.livemode), eq(tenants.tenantId, row.tenantId)),
      );
  },
};

export function defaultOwnerTenantDeps(): OwnerTenantDeps {
  return {
    repository: drizzleOwnerTenants,
    m4: m4Client,
    router: routerAdminConfigured() ? routerAdmin : null,
    newRef: randomUUID,
    now: () => new Date(),
  };
}

function plane(livemode: boolean): "live" | "sandbox" {
  return livemode ? "live" : "sandbox";
}

/** The owner's tenant for the plane, onboarded and registered with the router as needed. */
export async function ensureOwnerTenant(
  ownerId: string,
  livemode: boolean,
  deps: OwnerTenantDeps = defaultOwnerTenantDeps(),
): Promise<OwnerTenant> {
  let row = await deps.repository.find(ownerId, livemode);
  let firstKey: string | null = null;
  if (!row) {
    const onboarded = await deps.m4.onboardTenant(
      `owner ${ownerId} (${plane(livemode)})`,
      `owner-tenant:v1:${plane(livemode)}:${ownerId}`,
    );
    if (onboarded.kind !== "applied") {
      throw new OwnerTenantError("clearinghouse_unavailable", `The owner's M4 tenant could not be made: ${onboarded.detail}`);
    }
    row = await deps.repository.insert({ ownerId, livemode, tenantId: onboarded.value.tenantId });
    firstKey = onboarded.value.adminKey;
  }
  if (!row.routerRegisteredAt && deps.router) {
    const at = await registerWithRouter(row, firstKey, deps.router, deps);
    row = { ...row, routerRegisteredAt: at };
  }
  return row;
}

/**
 * The owner's own allocation in their tenant for the plane, allotted ($0) through the
 * router the first time. Refuses as unavailable while the router cannot allot: no
 * router configured, the tenant not registered with it yet, or the router failing.
 */
export async function ensureOwnerAllocation(
  ownerId: string,
  livemode: boolean,
  deps: OwnerTenantDeps = defaultOwnerTenantDeps(),
): Promise<{ tenantId: string; actorId: string; allocationId: string }> {
  const row = await ensureOwnerTenant(ownerId, livemode, deps);
  const actorId = ownerActorId(ownerId);
  if (row.ownerAllocationId) return { tenantId: row.tenantId, actorId, allocationId: row.ownerAllocationId };
  if (!deps.router || !row.routerRegisteredAt) {
    throw new OwnerTenantError("clearinghouse_unavailable", "The owner's tenant is not registered with the router yet");
  }
  const allotted = await deps.router.allot(row.tenantId, actorId, `owner ${ownerId}`, allotmentRef(row.tenantId, actorId));
  if (allotted.kind !== "applied") {
    throw new OwnerTenantError("clearinghouse_unavailable", `The router did not allot the owner: ${allotted.detail}`);
  }
  await deps.repository.saveOwnerAllocation(row, allotted.value.allocationId, deps.now());
  return { tenantId: row.tenantId, actorId, allocationId: allotted.value.allocationId };
}

async function registerWithRouter(
  row: OwnerTenant,
  firstKey: string | null,
  router: RouterAdminPort,
  deps: OwnerTenantDeps,
): Promise<Date | null> {
  const served = await router.served();
  if (served.kind !== "applied") {
    // Unknown whether the router serves it: issue no key until a lookup says it does not.
    console.warn(`[owner-tenants] the router's served tenants are unreadable: ${sanitizeForLog(served.detail)}`);
    return null;
  }
  if (served.value.some((t) => t.tenantId === row.tenantId)) {
    const at = deps.now();
    await deps.repository.markRegistered(row, at);
    return at;
  }
  let key = firstKey;
  if (!key) {
    const issued = await deps.m4.issueTenantAdminKey(row.tenantId, `owner-tenant-key:v1:${row.tenantId}:${deps.newRef()}`);
    if (issued.kind !== "applied") {
      console.warn(`[owner-tenants] no admin key for tenant ${sanitizeForLog(row.tenantId)}: ${sanitizeForLog(issued.detail)}`);
      return null;
    }
    key = issued.value;
  }
  const registered = await router.register(row.tenantId, key);
  if (registered.kind !== "applied") {
    console.warn(
      `[owner-tenants] the router did not register tenant ${sanitizeForLog(row.tenantId)}: ${sanitizeForLog(registered.detail)}`,
    );
    return null;
  }
  const at = deps.now();
  await deps.repository.markRegistered(row, at);
  return at;
}
