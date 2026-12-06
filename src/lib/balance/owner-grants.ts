/**
 * What the clearinghouse holds for an owner's M4 apps: each app's tenant grant, one per Stripe plane
 * (`app_clearinghouse_tenants`, docs/adr-app-tenants.md). It is not the owner's own credit:
 * - an end user's prepaid payment funds the grant and then that user's allocation (`allotted`);
 * - an owner's top-up funds the grant only, until it is allotted (`unallotted`);
 * - `spent` is what jobs have spent from allocations, and `held` is what is left: allotted + unallotted.
 *
 * An owner whose apps have no tenant has no grant to read and costs no clearinghouse call. A grant that
 * cannot be read is `unavailable`, never $0. The platform default app's grant is left out: it holds
 * builders' own accounts (builder-balance.ts), not money held for an app's users.
 */
import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appClearinghouseTenants, developerApps } from "@/db/schema";
import type { OwnerGrantApp, OwnerGrantPlane, OwnerGrantRead } from "@/lib/balance/owner-grant-view";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";

/** One app's tenant on one plane. */
export type AppTenantRef = { app: OwnerGrantApp; livemode: boolean; tenantId: string };

export type OwnerGrantDeps = {
  /** The tenants of the owner's apps. */
  tenants: (ownerId: string) => Promise<AppTenantRef[]>;
  m4: Pick<M4Port, "getGrant">;
  /** How long a page waits for one plane's grant before showing it as unavailable. */
  deadlineMs: number;
};

export const defaultOwnerGrantDeps: OwnerGrantDeps = {
  tenants: async (ownerId) => {
    const rows = await db
      .select({
        appId: developerApps.id,
        appName: developerApps.name,
        livemode: appClearinghouseTenants.livemode,
        tenantId: appClearinghouseTenants.tenantId,
      })
      .from(appClearinghouseTenants)
      .innerJoin(developerApps, eq(developerApps.id, appClearinghouseTenants.appId))
      .where(and(eq(developerApps.ownerId, ownerId), eq(developerApps.isPlatformDefault, 0)));
    return rows.map((row) => ({
      app: { id: row.appId, name: row.appName },
      livemode: row.livemode,
      tenantId: row.tenantId,
    }));
  },
  m4: m4Client,
  deadlineMs: 4_000,
};

function planeOf(tenant: AppTenantRef): OwnerGrantPlane {
  return tenant.livemode ? "live" : "sandbox";
}

/** The grant read, or a transient failure once the deadline passes. */
function getGrantWithin(tenantId: string, deps: OwnerGrantDeps): ReturnType<M4Port["getGrant"]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Awaited<ReturnType<M4Port["getGrant"]>>>((resolve) => {
    timer = setTimeout(
      () => resolve({ kind: "transient", detail: `no answer within ${deps.deadlineMs}ms` }),
      deps.deadlineMs,
    );
  });
  return Promise.race([deps.m4.getGrant(tenantId), late]).finally(() => clearTimeout(timer));
}

async function readGrant(tenant: AppTenantRef, deps: OwnerGrantDeps): Promise<OwnerGrantRead> {
  const plane = planeOf(tenant);
  const app = tenant.app;
  const read = await getGrantWithin(tenant.tenantId, deps);
  if (read.kind !== "applied") {
    console.warn("owner-grants: grant read failed", plane, read.detail);
    return { app, plane, kind: "unavailable" };
  }
  const g = read.value;
  return {
    app,
    plane,
    kind: "ok",
    grant: {
      status: g.status,
      heldUsdMicros: (g.allocatedUnspentUsdMicros + g.unallocatedUsdMicros).toString(),
      paidInUsdMicros: g.totalUsdMicros.toString(),
      spentUsdMicros: g.spentUsdMicros.toString(),
      allottedUsdMicros: g.allocatedUnspentUsdMicros.toString(),
      unallottedUsdMicros: g.unallocatedUsdMicros.toString(),
    },
  };
}

/** Each of the owner's apps' grants, live first, then by app name; none without a tenant. */
export async function readOwnerGrants(
  ownerId: string,
  deps: OwnerGrantDeps = defaultOwnerGrantDeps,
): Promise<OwnerGrantRead[]> {
  const tenants = await deps.tenants(ownerId);
  const ordered = tenants.toSorted(
    (a, b) => Number(b.livemode) - Number(a.livemode) || a.app.name.localeCompare(b.app.name),
  );
  return Promise.all(ordered.map((tenant) => readGrant(tenant, deps)));
}
