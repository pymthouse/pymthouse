/**
 * A user's allocation in the app's tenant (docs/adr-app-tenants.md): actor
 * `eu_{end_users.id}`, allotted ($0) through the owner's worker the first time the user needs
 * one, under a reference fixed by tenant and actor, so asking again answers the same
 * allocation. Funding it is the prepaid saga's (a merchant payment) or the owner's.
 */
import { findOrCreateAppEndUser } from "@/lib/billing/end-users";
import { allotmentRef, endUserActorId } from "@/lib/clearinghouse/actors";
import {
  AppTenantError,
  defaultAppTenantDeps,
  ensureAppTenant,
  registeredWorkerAdmin,
  type AppTenantDeps,
} from "@/lib/clearinghouse/app-tenants";

export type EndUserAllocation = { tenantId: string; actorId: string; allocationId: string };

export type EndUserAllocationDeps = AppTenantDeps & {
  endUser: (appId: string, externalUserId: string) => Promise<{ id: string }>;
};

export function defaultEndUserAllocationDeps(): EndUserAllocationDeps {
  return {
    ...defaultAppTenantDeps(),
    endUser: findOrCreateAppEndUser,
  };
}

/** Refuses as unavailable (AppTenantError, 503) while the owner's worker cannot allot. */
export async function allotEndUser(
  input: { appId: string; ownerId: string; externalUserId: string; livemode: boolean },
  deps: EndUserAllocationDeps = defaultEndUserAllocationDeps(),
): Promise<EndUserAllocation> {
  const tenant = await ensureAppTenant({ appId: input.appId, ownerId: input.ownerId }, input.livemode, deps);
  const admin = await registeredWorkerAdmin(tenant, deps);
  const actorId = endUserActorId((await deps.endUser(input.appId, input.externalUserId)).id);
  const label = `${input.appId} ${input.externalUserId}`.slice(0, 200);
  const allotted = await admin.allot(tenant.tenantId, actorId, label, allotmentRef(tenant.tenantId, actorId));
  if (allotted.kind !== "applied") {
    throw new AppTenantError("clearinghouse_unavailable", `The worker did not allot the user: ${allotted.detail}`);
  }
  return { tenantId: tenant.tenantId, actorId, allocationId: allotted.value.allocationId };
}
