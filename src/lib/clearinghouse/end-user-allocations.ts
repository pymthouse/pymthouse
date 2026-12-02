/**
 * A user's allocation in the app owner's tenant (docs/adr-owner-tenants.md): actor
 * `eu_{end_users.id}`, allotted ($0) through the router the first time the user needs
 * one, under a reference fixed by tenant and actor, so asking again answers the same
 * allocation. Funding it is the prepaid saga's (a merchant payment) or the owner's.
 */
import { findOrCreateAppEndUser } from "@/lib/billing/end-users";
import { allotmentRef, endUserActorId } from "@/lib/clearinghouse/actors";
import {
  defaultOwnerTenantDeps,
  ensureOwnerTenant,
  OwnerTenantError,
  type OwnerTenantDeps,
} from "@/lib/clearinghouse/owner-tenants";

export type EndUserAllocation = { tenantId: string; actorId: string; allocationId: string };

export type EndUserAllocationDeps = OwnerTenantDeps & {
  endUserId: (appId: string, externalUserId: string) => Promise<string>;
};

export function defaultEndUserAllocationDeps(): EndUserAllocationDeps {
  return {
    ...defaultOwnerTenantDeps(),
    endUserId: async (appId, externalUserId) => (await findOrCreateAppEndUser(appId, externalUserId)).id,
  };
}

/** Refuses as unavailable (OwnerTenantError, 503) while the router cannot allot. */
export async function allotEndUser(
  input: { appId: string; ownerId: string; externalUserId: string; livemode: boolean },
  deps: EndUserAllocationDeps = defaultEndUserAllocationDeps(),
): Promise<EndUserAllocation> {
  const tenant = await ensureOwnerTenant(input.ownerId, input.livemode, deps);
  if (!deps.router || !tenant.routerRegisteredAt) {
    throw new OwnerTenantError("clearinghouse_unavailable", "The owner's tenant is not registered with the router yet");
  }
  const actorId = endUserActorId(await deps.endUserId(input.appId, input.externalUserId));
  const label = `${input.appId} ${input.externalUserId}`.slice(0, 200);
  const allotted = await deps.router.allot(tenant.tenantId, actorId, label, allotmentRef(tenant.tenantId, actorId));
  if (allotted.kind !== "applied") {
    throw new OwnerTenantError("clearinghouse_unavailable", `The router did not allot the user: ${allotted.detail}`);
  }
  return { tenantId: tenant.tenantId, actorId, allocationId: allotted.value.allocationId };
}
