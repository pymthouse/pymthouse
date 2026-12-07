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

/**
 * The worker refused the allotment for good: the actor already holds an allocation the worker did not
 * make, such as one allotted at the clearinghouse before the worker served the tenant. The worker cannot
 * take it over, so asking again never helps: an operator must revoke it, and the next allotment is the
 * worker's.
 */
export class EndUserAlreadyAllotted extends Error {
  constructor(readonly detail: string) {
    super(
      "This user already has an allocation in the app's tenant that its worker did not make, and the worker " +
        `cannot take it over: an operator must revoke it (${detail})`,
    );
  }
}

export type EndUserAllocationDeps = AppTenantDeps & {
  endUser: (appId: string, externalUserId: string) => Promise<{ id: string }>;
};

export function defaultEndUserAllocationDeps(): EndUserAllocationDeps {
  return {
    ...defaultAppTenantDeps(),
    endUser: findOrCreateAppEndUser,
  };
}

/**
 * Refuses as unavailable (AppTenantError, 503) while the owner's worker cannot allot, and with
 * EndUserAlreadyAllotted when it never will.
 */
export async function allotEndUser(
  input: { appId: string; ownerId: string; externalUserId: string; livemode: boolean },
  deps: EndUserAllocationDeps = defaultEndUserAllocationDeps(),
): Promise<EndUserAllocation> {
  const tenant = await ensureAppTenant({ appId: input.appId, ownerId: input.ownerId }, input.livemode, deps);
  const admin = await registeredWorkerAdmin(tenant, deps);
  const actorId = endUserActorId((await deps.endUser(input.appId, input.externalUserId)).id);
  const label = `${input.appId} ${input.externalUserId}`.slice(0, 200);
  const allotted = await admin.allot(tenant.tenantId, actorId, label, allotmentRef(tenant.tenantId, actorId));
  if (allotted.kind === "conflict") throw new EndUserAlreadyAllotted(allotted.detail);
  if (allotted.kind !== "applied") {
    throw new AppTenantError("clearinghouse_unavailable", `The worker did not allot the user: ${allotted.detail}`);
  }
  return { tenantId: tenant.tenantId, actorId, allocationId: allotted.value.allocationId };
}
