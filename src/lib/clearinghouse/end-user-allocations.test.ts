import assert from "node:assert/strict";
import test from "node:test";

import { allotEndUser, type EndUserAllocationDeps } from "@/lib/clearinghouse/end-user-allocations";
import { AppTenantError, type AppTenantRow } from "@/lib/clearinghouse/app-tenants";
import { EndUserAlreadyAllotted } from "@/lib/clearinghouse/end-user-allocations";
import type { WorkerAdminPort } from "@/lib/workers/types";
import { workerOf } from "@/test-utils/workers";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const AT = new Date("2026-12-02T00:00:00Z");

function arrange(registered: boolean, worker: WorkerAdminPort | null) {
  const row: AppTenantRow = {
    appId: "app_1",
    livemode: false,
    tenantId: "t_app",
    routerRegisteredAt: registered ? AT : null,
  };
  const deps: EndUserAllocationDeps = {
    repository: {
      find: async () => row,
      insert: async () => row,
      markRegistered: async () => {},
    },
    m4: fakeM4(ACTOR).port,
    worker: workerOf(worker),
    newRef: () => "ref",
    now: () => AT,
    endUser: async (appId, externalUserId) => ({ id: `${appId}-${externalUserId}` }),
  };
  return deps;
}

function recordingWorker(allotted: string[]): WorkerAdminPort {
  return {
    served: async () => ({ kind: "applied", value: [{ tenantId: "t_app", home: false }] }),
    register: async () => ({ kind: "applied", value: undefined }),
    allot: async (tenantId, actorId, label, ref) => {
      allotted.push(`${tenantId}|${actorId}|${label}|${ref}`);
      return { kind: "applied", value: { allocationId: "alloc_u" } };
    },
  };
}

test("a user is allotted as eu_{end_users.id} in the app's tenant for the plane, under a fixed reference", async () => {
  const allotted: string[] = [];
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  assert.deepEqual(await allotEndUser(input, arrange(true, recordingWorker(allotted))), {
    tenantId: "t_app",
    actorId: "eu_app_1-u1",
    allocationId: "alloc_u",
  });
  assert.deepEqual(allotted, ["t_app|eu_app_1-u1|app_1 u1|actor-allot:v1:t_app:eu_app_1-u1"]);
});

test("no worker, or a tenant the worker does not serve yet, refuses as unavailable without allotting", async () => {
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  await assert.rejects(allotEndUser(input, arrange(true, null)), AppTenantError);
  const allotted: string[] = [];
  const worker = recordingWorker(allotted);
  // The registration attempt fails, so the tenant stays unregistered.
  worker.served = async () => ({ kind: "transient", detail: "down" });
  worker.register = async () => ({ kind: "transient", detail: "down" });
  await assert.rejects(allotEndUser(input, arrange(false, worker)), AppTenantError);
  assert.deepEqual(allotted, []);
});

test("a worker that will not allot refuses as unavailable", async () => {
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  const worker = recordingWorker([]);
  worker.allot = async () => ({ kind: "permanent", status: 402, detail: "no admin key of tenant" });
  await assert.rejects(allotEndUser(input, arrange(true, worker)), AppTenantError);
});

test("an actor holding an allocation the worker did not make is refused for good, not as unavailable", async () => {
  const input = { appId: "app_1", ownerId: "owner_1", externalUserId: "u1", livemode: false };
  const worker = recordingWorker([]);
  worker.allot = async () => ({ kind: "conflict", detail: "actor already allotted" });
  const err = await allotEndUser(input, arrange(true, worker)).catch((e: unknown) => e);
  assert.ok(err instanceof EndUserAlreadyAllotted);
  assert.match(err.message, /operator must revoke it \(actor already allotted\)/);
});
