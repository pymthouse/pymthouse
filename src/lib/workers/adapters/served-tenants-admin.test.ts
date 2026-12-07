import assert from "node:assert/strict";
import test from "node:test";

import { servedTenantsAdmin } from "@/lib/workers/adapters/served-tenants-admin";

const worker = servedTenantsAdmin({ origin: "http://worker.invalid", token: "worker-admin" });

function withWorker(t: test.TestContext, respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const seen: Array<{ url: URL; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    seen.push({ url, init });
    return respond(url, init);
  });
  return seen;
}

test("served lists the worker's tenants with the admin bearer", async (t) => {
  const seen = withWorker(t, () =>
    Response.json([
      { tenant_id: "home", home: true, registered_at: null },
      { tenant_id: "t2", home: false, registered_at: "2026-12-02T00:00:00Z" },
      { home: false },
    ]),
  );
  assert.deepEqual(await worker.served(), {
    kind: "applied",
    value: [
      { tenantId: "home", home: true },
      { tenantId: "t2", home: false },
    ],
  });
  assert.equal(seen[0].url.pathname, "/v1/served-tenants");
  assert.equal(new Headers(seen[0].init.headers).get("authorization"), "Bearer worker-admin");
});

test("register puts the tenant's key, and the worker's refusals are classified without echoing it", async (t) => {
  let status = 200;
  const seen = withWorker(t, () => (status === 200 ? Response.json({ tenant_id: "t 2" }) : new Response("lpk_secret", { status })));
  assert.deepEqual(await worker.register("t 2", "lpk_secret"), { kind: "applied", value: undefined });
  assert.equal(seen[0].init.method, "PUT");
  assert.equal(seen[0].url.pathname, "/v1/served-tenants/t%202");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { key: "lpk_secret" });

  status = 400;
  const refused = await worker.register("t2", "lpk_secret");
  assert.equal(refused.kind, "permanent");
  assert.ok(!JSON.stringify(refused).includes("lpk_secret"));
  status = 503;
  assert.equal((await worker.register("t2", "k")).kind, "transient");
});

test("allot posts a $0 allocation under the reference and checks the answer names the tenant and actor", async (t) => {
  let answer: Record<string, unknown> = { tenant_id: "t 1", actor_id: "eu_1", allocation_id: "alloc_1" };
  const seen = withWorker(t, () => Response.json(answer, { status: 201 }));
  assert.deepEqual(await worker.allot("t 1", "eu_1", "app u", "actor-allot:v1:t 1:eu_1"), {
    kind: "applied",
    value: { allocationId: "alloc_1" },
  });
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].url.pathname, "/v1/served-tenants/t%201/actors/eu_1/allocation");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
    amount: { amount: "0", currency: "USD" },
    label: "app u",
    operation_ref: "actor-allot:v1:t 1:eu_1",
  });
  answer = { tenant_id: "other", actor_id: "eu_1", allocation_id: "alloc_1" };
  assert.equal((await worker.allot("t 1", "eu_1", "", "r")).kind, "permanent");
  answer = { tenant_id: "t 1", actor_id: "eu_1" };
  assert.equal((await worker.allot("t 1", "eu_1", "", "r")).kind, "transient");
});

test("a worker's 409 is a definite conflict, unless it says the operation is still running", async (t) => {
  let answer: Response = Response.json({ detail: "actor eu_1 already has an allocation (alloc_0)" }, { status: 409 });
  withWorker(t, () => answer);
  const passedThrough = await worker.allot("t 1", "eu_1", "", "r");
  assert.deepEqual(passedThrough, { kind: "conflict", detail: "worker answered HTTP 409" });
  answer = Response.json({ code: "already_allotted", detail: "actor eu_1 already has an allocation" }, { status: 409 });
  assert.deepEqual(await worker.allot("t 1", "eu_1", "", "r"), { kind: "conflict", detail: "worker answered HTTP 409 (already_allotted)" });
  answer = Response.json({ code: "operation_in_progress" }, { status: 409 });
  assert.equal((await worker.allot("t 1", "eu_1", "", "r")).kind, "transient");
  answer = new Response("busy", { status: 409, headers: { "retry-after": "2" } });
  assert.equal((await worker.allot("t 1", "eu_1", "", "r")).kind, "transient");
});
