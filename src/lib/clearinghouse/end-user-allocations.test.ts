import assert from "node:assert/strict";
import test from "node:test";

import { allotEndUser, type EndUserAllocationDeps } from "@/lib/clearinghouse/end-user-allocations";
import { OwnerTenantError, type OwnerTenant } from "@/lib/clearinghouse/owner-tenants";
import type { RouterAdminPort } from "@/lib/clearinghouse/router-admin";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const AT = new Date("2026-12-02T00:00:00Z");

function arrange(registered: boolean, router: RouterAdminPort | null) {
  const row: OwnerTenant = {
    ownerId: "owner_1",
    livemode: false,
    tenantId: "t_owner",
    routerRegisteredAt: registered ? AT : null,
    ownerAllocationId: null,
  };
  const deps: EndUserAllocationDeps = {
    repository: {
      find: async () => row,
      insert: async () => row,
      markRegistered: async () => {},
      saveOwnerAllocation: async () => {},
    },
    m4: fakeM4(ACTOR).port,
    router,
    newRef: () => "ref",
    now: () => AT,
    endUser: async (appId, externalUserId) => ({ id: `${appId}-${externalUserId}` }),
  };
  return deps;
}

function recordingRouter(allotted: string[]): RouterAdminPort {
  return {
    served: async () => ({ kind: "applied", value: [{ tenantId: "t_owner", home: false }] }),
    register: async () => ({ kind: "applied", value: undefined }),
    allot: async (tenantId, actorId, label, ref) => {
      allotted.push(`${tenantId}|${actorId}|${label}|${ref}`);
      return { kind: "applied", value: { allocationId: "alloc_u" } };
    },
  };
}

test("a user is allotted as eu_{end_users.id} in the owner's tenant for the plane, under a fixed reference", async () => {
  const allotted: string[] = [];
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  assert.deepEqual(await allotEndUser(input, arrange(true, recordingRouter(allotted))), {
    tenantId: "t_owner",
    actorId: "eu_app_1-u1",
    allocationId: "alloc_u",
  });
  assert.deepEqual(allotted, ["t_owner|eu_app_1-u1|app_1 u1|actor-allot:v1:t_owner:eu_app_1-u1"]);
});

test("no router, or a tenant the router does not serve yet, refuses as unavailable without allotting", async () => {
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  await assert.rejects(allotEndUser(input, arrange(true, null)), OwnerTenantError);
  const allotted: string[] = [];
  const router = recordingRouter(allotted);
  // The registration attempt fails, so the tenant stays unregistered.
  router.served = async () => ({ kind: "transient", detail: "down" });
  router.register = async () => ({ kind: "transient", detail: "down" });
  await assert.rejects(allotEndUser(input, arrange(false, router)), OwnerTenantError);
  assert.deepEqual(allotted, []);
});
