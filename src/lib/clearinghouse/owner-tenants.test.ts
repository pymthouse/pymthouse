import assert from "node:assert/strict";
import test from "node:test";

import type { M4Result } from "@/lib/clearinghouse/m4-client";
import {
  ensureOwnerAllocation,
  ensureOwnerTenant,
  OwnerTenantError,
  type OwnerTenant,
  type OwnerTenantDeps,
  type OwnerTenantRepository,
} from "@/lib/clearinghouse/owner-tenants";
import type { ServedTenant, WorkerAdminPort } from "@/lib/workers/types";
import { workerOf } from "@/test-utils/workers";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const AT = new Date("2026-12-02T00:00:00Z");

function memoryTenants(): OwnerTenantRepository & { rows: Map<string, OwnerTenant> } {
  const rows = new Map<string, OwnerTenant>();
  const key = (ownerId: string, livemode: boolean) => `${ownerId}|${livemode}`;
  return {
    rows,
    async find(ownerId, livemode) {
      const row = rows.get(key(ownerId, livemode));
      return row ? { ...row } : null;
    },
    async insert(row) {
      const k = key(row.ownerId, row.livemode);
      if (!rows.has(k)) rows.set(k, { ...row, routerRegisteredAt: null, ownerAllocationId: null });
      return { ...rows.get(k)! };
    },
    async markRegistered(row, at) {
      const held = rows.get(key(row.ownerId, row.livemode));
      if (held?.tenantId === row.tenantId && !held.routerRegisteredAt) held.routerRegisteredAt = at;
    },
    async saveOwnerAllocation(row, allocationId) {
      const held = rows.get(key(row.ownerId, row.livemode));
      if (held?.tenantId === row.tenantId) held.ownerAllocationId = allocationId;
    },
  };
}

function fakeWorker(served: ServedTenant[] = [{ tenantId: "home", home: true }]) {
  const registered: { tenantId: string; key: string }[] = [];
  const answers: M4Result[] = [];
  const allotted: { tenantId: string; actorId: string; ref: string }[] = [];
  const allotAnswers: M4Result<{ allocationId: string }>[] = [];
  const worker: WorkerAdminPort = {
    async served() {
      return { kind: "applied", value: [...served, ...registered.map((r) => ({ tenantId: r.tenantId, home: false }))] };
    },
    async register(tenantId, key) {
      const answer = answers.shift() ?? { kind: "applied", value: undefined };
      if (answer.kind === "applied") registered.push({ tenantId, key });
      return answer;
    },
    async allot(tenantId, actorId, _label, ref) {
      allotted.push({ tenantId, actorId, ref });
      return allotAnswers.shift() ?? { kind: "applied", value: { allocationId: `alloc_${actorId}` } };
    },
  };
  return { worker, registered, answers, allotted, allotAnswers };
}

function arrange(worker: WorkerAdminPort | null = fakeWorker().worker) {
  const repository = memoryTenants();
  const m4 = fakeM4(ACTOR);
  let n = 0;
  const deps: OwnerTenantDeps = { repository, m4: m4.port, worker: workerOf(worker), newRef: () => `ref${++n}`, now: () => AT };
  return { deps, repository, m4 };
}

test("an owner's first need onboards a tenant per plane under a fixed reference and registers its first key", async () => {
  const fake = fakeWorker();
  const { deps, repository, m4 } = arrange(fake.worker);
  const sandbox = (await ensureOwnerTenant("owner_1", false, deps)).tenantId;
  assert.equal(sandbox, "tenant_of_owner-tenant:v1:sandbox:owner_1");
  assert.deepEqual(fake.registered, [{ tenantId: sandbox, key: "lpk_first_owner-tenant:v1:sandbox:owner_1" }]);
  assert.equal(repository.rows.get("owner_1|false")?.routerRegisteredAt, AT);

  const live = (await ensureOwnerTenant("owner_1", true, deps)).tenantId;
  assert.notEqual(live, sandbox, "each plane has its own tenant");
  // Known and registered: no further calls
  assert.equal((await ensureOwnerTenant("owner_1", false, deps)).tenantId, sandbox);
  assert.deepEqual(
    m4.calls.map((c) => c.op),
    ["onboardTenant", "onboardTenant"],
  );
  assert.equal(fake.registered.length, 2);
});

test("a clearinghouse that cannot onboard refuses as unavailable and records nothing", async () => {
  const { deps, repository, m4 } = arrange();
  m4.next("onboardTenant", { kind: "transient", detail: "down" });
  await assert.rejects(
    ensureOwnerTenant("owner_1", true, deps),
    (err) => err instanceof OwnerTenantError && err.status === 503,
  );
  assert.equal(repository.rows.size, 0);
  // The retry sends the same reference, so the clearinghouse answers one tenant however often it is asked.
  await ensureOwnerTenant("owner_1", true, deps);
  assert.deepEqual(
    m4.calls.map((c) => c.ref),
    ["owner-tenant:v1:live:owner_1", "owner-tenant:v1:live:owner_1"],
  );
});

test("an unreachable worker leaves the tenant usable and unregistered, and a later call issues a key and registers it", async () => {
  const fake = fakeWorker();
  const { deps, repository, m4 } = arrange(fake.worker);
  fake.answers.push({ kind: "transient", detail: "worker answered HTTP 503" });
  const tenant = (await ensureOwnerTenant("owner_1", true, deps)).tenantId;
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, null);

  // The first key went with the lost answer; the next call issues a new one under a fresh reference.
  assert.equal((await ensureOwnerTenant("owner_1", true, deps)).tenantId, tenant);
  assert.deepEqual(m4.calls.at(-1), { op: "issueTenantAdminKey", tenantId: tenant, ref: `owner-tenant-key:v1:${tenant}:ref1` });
  assert.deepEqual(fake.registered, [{ tenantId: tenant, key: `lpk_issued_owner-tenant-key:v1:${tenant}:ref1` }]);
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, AT);
});

test("a tenant the worker already serves is marked registered without a key", async () => {
  const fake = fakeWorker([{ tenantId: "bound_by_admin", home: false }]);
  const { deps, repository, m4 } = arrange(fake.worker);
  await repository.insert({ ownerId: "owner_1", livemode: true, tenantId: "bound_by_admin" });
  assert.equal((await ensureOwnerTenant("owner_1", true, deps)).tenantId, "bound_by_admin");
  assert.equal(m4.calls.length, 0);
  assert.equal(fake.registered.length, 0);
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, AT);
});

test("a key the clearinghouse will not issue leaves the tenant unregistered", async () => {
  const { deps, repository, m4 } = arrange();
  await repository.insert({ ownerId: "owner_1", livemode: true, tenantId: "t1" });
  m4.next("issueTenantAdminKey", { kind: "permanent", status: 403, detail: "forbidden" });
  assert.equal((await ensureOwnerTenant("owner_1", true, deps)).tenantId, "t1");
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, null);
});

test("with no worker configured the tenant is made and left for registration later", async () => {
  const { deps, repository } = arrange(null);
  await ensureOwnerTenant("owner_1", false, deps);
  assert.equal(repository.rows.get("owner_1|false")?.routerRegisteredAt, null);
});

test("the owner's own allocation is allotted through the worker once per tenant, under a fixed reference", async () => {
  const fake = fakeWorker();
  const { deps, repository } = arrange(fake.worker);
  const first = await ensureOwnerAllocation("owner_1", true, deps);
  const tenantId = repository.rows.get("owner_1|true")!.tenantId;
  assert.deepEqual(first, { tenantId, actorId: "owner-owner_1", allocationId: "alloc_owner-owner_1" });
  assert.deepEqual(fake.allotted, [
    { tenantId, actorId: "owner-owner_1", ref: `actor-allot:v1:${tenantId}:owner-owner_1` },
  ]);
  assert.deepEqual(await ensureOwnerAllocation("owner_1", true, deps), first);
  assert.equal(fake.allotted.length, 1, "a recorded allocation is not allotted again");
});

test("the owner's allocation waits for the worker: unregistered, unconfigured or failing refuses as unavailable", async () => {
  const fake = fakeWorker();
  fake.answers.push({ kind: "transient", detail: "worker answered HTTP 503" });
  const unregistered = arrange(fake.worker);
  await assert.rejects(ensureOwnerAllocation("owner_1", true, unregistered.deps), OwnerTenantError);
  assert.equal(fake.allotted.length, 0);

  await assert.rejects(ensureOwnerAllocation("owner_1", true, arrange(null).deps), OwnerTenantError);

  const failing = fakeWorker();
  failing.allotAnswers.push({ kind: "permanent", status: 402, detail: "no admin key of tenant" });
  const refused = arrange(failing.worker);
  await assert.rejects(ensureOwnerAllocation("owner_1", true, refused.deps), OwnerTenantError);
  assert.equal(refused.repository.rows.get("owner_1|true")?.ownerAllocationId, null);
});

test("a registration that finishes after the plane was rebound does not mark the new tenant registered", async () => {
  const fake = fakeWorker();
  const { deps, repository } = arrange(fake.worker);
  await repository.insert({ ownerId: "owner_1", livemode: true, tenantId: "tenant_a" });
  // An admin rebinds the plane to tenant_b while tenant_a's registration is in flight.
  fake.worker.register = async () => {
    repository.rows.get("owner_1|true")!.tenantId = "tenant_b";
    return { kind: "applied", value: undefined };
  };
  await ensureOwnerTenant("owner_1", true, deps);
  assert.equal(repository.rows.get("owner_1|true")?.tenantId, "tenant_b");
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, null);
});

test("a failed served-tenant lookup issues no key and leaves the tenant unregistered", async () => {
  const fake = fakeWorker();
  const { deps, repository, m4 } = arrange(fake.worker);
  await repository.insert({ ownerId: "owner_1", livemode: true, tenantId: "t1" });
  fake.worker.served = async () => ({ kind: "transient", detail: "worker answered HTTP 503" });
  await ensureOwnerTenant("owner_1", true, deps);
  await ensureOwnerTenant("owner_1", true, deps);
  assert.deepEqual(m4.calls, [], "no admin key is issued while the lookup fails");
  assert.deepEqual(fake.registered, []);
  assert.equal(repository.rows.get("owner_1|true")?.routerRegisteredAt, null);
});
