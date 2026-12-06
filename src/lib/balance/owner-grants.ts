/**
 * What the clearinghouse holds for an owner's M4 apps: the tenant grant, one per Stripe plane
 * (`owner_clearinghouse_tenants`). It is not the owner's own credit:
 * - an end user's prepaid payment funds the grant and then that user's allocation (`allotted`);
 * - an owner's top-up funds the grant only, until it is allotted (`unallotted`);
 * - `spent` is what jobs have spent from allocations, and `held` is what is left: allotted + unallotted.
 *
 * An owner with no tenant has no grant to read and costs no clearinghouse call. A plane whose grant
 * cannot be read is `unavailable`, never $0.
 */
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { ownerClearinghouseTenants } from "@/db/schema";
import type { OwnerGrantPlane, OwnerGrantRead } from "@/lib/balance/owner-grant-view";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";

export type OwnerTenantRef = { livemode: boolean; tenantId: string };

export type OwnerGrantDeps = {
  tenants: (ownerId: string) => Promise<OwnerTenantRef[]>;
  m4: Pick<M4Port, "getGrant">;
  /** How long a page waits for one plane's grant before showing it as unavailable. */
  deadlineMs: number;
};

export const defaultOwnerGrantDeps: OwnerGrantDeps = {
  tenants: (ownerId) =>
    db
      .select({ livemode: ownerClearinghouseTenants.livemode, tenantId: ownerClearinghouseTenants.tenantId })
      .from(ownerClearinghouseTenants)
      .where(eq(ownerClearinghouseTenants.ownerId, ownerId)),
  m4: m4Client,
  deadlineMs: 4_000,
};

function planeOf(tenant: OwnerTenantRef): OwnerGrantPlane {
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

async function readGrant(tenant: OwnerTenantRef, deps: OwnerGrantDeps): Promise<OwnerGrantRead> {
  const plane = planeOf(tenant);
  const read = await getGrantWithin(tenant.tenantId, deps);
  if (read.kind !== "applied") {
    console.warn("owner-grants: grant read failed", plane, read.detail);
    return { plane, kind: "unavailable" };
  }
  const g = read.value;
  return {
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

/** The owner's grant on each plane they have a tenant on, live first; none without a tenant. */
export async function readOwnerGrants(
  ownerId: string,
  deps: OwnerGrantDeps = defaultOwnerGrantDeps,
): Promise<OwnerGrantRead[]> {
  const tenants = await deps.tenants(ownerId);
  const ordered = [...tenants].sort((a, b) => Number(b.livemode) - Number(a.livemode));
  return Promise.all(ordered.map((tenant) => readGrant(tenant, deps)));
}
