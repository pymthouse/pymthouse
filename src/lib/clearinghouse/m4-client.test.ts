import assert from "node:assert/strict";
import test from "node:test";

import {
  fundAllocation,
  fundGrant,
  formatUsdMicros,
  getActor,
  getGrant,
  getWalletReport,
  issueTenantAdminKey,
  onboardTenant,
} from "@/lib/clearinghouse/m4-client";

const allocation = {
  tenant_id: "tenant_1",
  actor_id: "actor_1",
  allocation_id: "alloc_1",
  status: "active",
  currency: "USD",
  grant_id: "tenant_1",
};

function withM4(t: test.TestContext, respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const previous = { url: process.env.M4_PRIVATE_URL, token: process.env.M4_ADMIN_TOKEN };
  process.env.M4_PRIVATE_URL = "http://m4-private.invalid";
  process.env.M4_ADMIN_TOKEN = "admin-token";
  const seen: Array<{ url: URL; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    seen.push({ url, init });
    return respond(url, init);
  });
  t.after(() => {
    process.env.M4_PRIVATE_URL = previous.url;
    process.env.M4_ADMIN_TOKEN = previous.token;
  });
  return seen;
}

test("fundGrant posts the admin named-tenant grant top-up on the private listener", async (t) => {
  const seen = withM4(t, () => new Response(null, { status: 204 }));
  assert.deepEqual(await fundGrant("tenant_1", 20_000_000n, "prepaid-grant:v1:live:acct_1:pi_1"), {
    kind: "applied",
    value: undefined,
  });
  const [{ url, init }] = seen;
  assert.equal(url.origin, "http://m4-private.invalid");
  assert.equal(url.pathname, "/v1/clearinghouse/tenants/tenant_1/grant/top-up");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer admin-token");
  assert.deepEqual(JSON.parse(String(init.body)), {
    amount: { amount: "20.000000", currency: "USD" },
    operation_ref: "prepaid-grant:v1:live:acct_1:pi_1",
  });
});

test("fundAllocation sends expected_allocation_id and checks the confirmed allocation", async (t) => {
  let answer: Record<string, unknown> = allocation;
  const seen = withM4(t, () => Response.json(answer));
  const ok = await fundAllocation("tenant_1", "actor_1", "alloc_1", 1_230_000n, "prepaid-alloc:v1:sbx:acct_1:pi_1");
  assert.equal(ok.kind, "applied");
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/tenants/tenant_1/actors/actor_1/allocation/top-up");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
    amount: { amount: "1.230000", currency: "USD" },
    operation_ref: "prepaid-alloc:v1:sbx:acct_1:pi_1",
    expected_allocation_id: "alloc_1",
  });
  answer = { ...allocation, allocation_id: "alloc_other" };
  const wrong = await fundAllocation("tenant_1", "actor_1", "alloc_1", 1n, "r");
  assert.equal(wrong.kind, "permanent");
});

test("an unreadable top-up answer is transient, so the same ref is replayed", async (t) => {
  withM4(t, () => new Response("{\"tenant_id\":", { status: 200, headers: { "content-type": "application/json" } }));
  const lost = await fundAllocation("tenant_1", "actor_1", "alloc_1", 1n, "prepaid-alloc:v1:sbx:acct_1:pi_1");
  assert.equal(lost.kind, "transient");
});

test("getActor reads the admin named-tenant allocation", async (t) => {
  const seen = withM4(t, () => Response.json(allocation));
  const result = await getActor("tenant_1", "actor 1");
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/tenants/tenant_1/actors/actor%201/allocation");
  assert.deepEqual(result, {
    kind: "applied",
    value: {
      tenantId: "tenant_1",
      actorId: "actor_1",
      allocationId: "alloc_1",
      status: "active",
      currency: "USD",
      allowance: null,
    },
  });
});

test("getActor reads the allowance exactly: available floored, granted and spent rounded half up", async (t) => {
  // The staging answer of 5 December 2026: $5 granted, three short paid chats spent.
  withM4(t, () =>
    Response.json({
      ...allocation,
      allowance: {
        allocation_id: "alloc_1",
        status: "active",
        granted: { amount: "5", currency: "USD" },
        spent: { amount: "0.000032916612135703", currency: "USD" },
        available: { amount: "4.999967083387864297", currency: "USD" },
      },
    }),
  );
  const result = await getActor("tenant_1", "actor_1");
  assert.equal(result.kind, "applied");
  assert.deepEqual(result.kind === "applied" && result.value.allowance, {
    status: "active",
    grantedUsdMicros: 5_000_000n,
    spentUsdMicros: 33n,
    availableUsdMicros: 4_999_967n,
  });
});

test("an allowance the provider could not read is unknown, and the allocation is still read", async (t) => {
  let allowance: unknown = null;
  withM4(t, () => Response.json({ ...allocation, allowance }));
  const unknown = await getActor("tenant_1", "actor_1");
  assert.equal(unknown.kind === "applied" && unknown.value.allowance, null);
  allowance = { status: "active", granted: { amount: "5", currency: "EUR" }, spent: null, available: { amount: "1e3", currency: "USD" } };
  const odd = await getActor("tenant_1", "actor_1");
  assert.deepEqual(odd.kind === "applied" && odd.value.allowance, {
    status: "active",
    grantedUsdMicros: null,
    spentUsdMicros: null,
    availableUsdMicros: null,
  });
});

test("getGrant reads the tenant's grant", async (t) => {
  const seen = withM4(t, () =>
    Response.json({
      tenant_id: "tenant_1",
      name: "PymtHouse",
      status: "active",
      total: { amount: "95", currency: "USD" },
      unallocated: { amount: "0", currency: "USD" },
      spent: { amount: "0.044331895446087872", currency: "USD" },
      allocated_unspent: { amount: "94.955668104553912128", currency: "USD" },
    }),
  );
  assert.deepEqual(await getGrant("tenant_1"), {
    kind: "applied",
    value: {
      tenantId: "tenant_1",
      status: "active",
      totalUsdMicros: 95_000_000n,
      unallocatedUsdMicros: 0n,
      spentUsdMicros: 44_332n,
      allocatedUnspentUsdMicros: 94_955_668n,
    },
  });
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/tenants/tenant_1/grant");
  assert.equal(seen[0].init.method, "GET");
});

test("a grant answer without its amounts is unreadable, and a bad tenant id is never sent", async (t) => {
  const seen = withM4(t, () => Response.json({ tenant_id: "tenant_1", status: "active" }));
  assert.equal((await getGrant("tenant_1")).kind, "transient");
  assert.equal((await getGrant("a/b")).kind, "permanent");
  assert.equal(seen.length, 1);
});

test("onboardTenant creates a $0 grant under the reference and returns the first admin key once", async (t) => {
  let answer: Record<string, unknown> = { tenant_id: "t_new", name: "n", admin_key: { token: "lpk_first", replayed: false } };
  const seen = withM4(t, () => Response.json(answer, { status: 201 }));
  assert.deepEqual(await onboardTenant("owner o1 (live)", "owner-tenant:v1:live:o1"), {
    kind: "applied",
    value: { tenantId: "t_new", adminKey: "lpk_first" },
  });
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/tenants");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
    name: "owner o1 (live)",
    amount: { amount: "0", currency: "USD" },
    admin_actor_id: "pymthouse",
    operation_ref: "owner-tenant:v1:live:o1",
  });
  // A replayed reference answers the same tenant without its key.
  answer = { tenant_id: "t_new", name: "n", admin_key: { token: null, replayed: true } };
  assert.deepEqual(await onboardTenant("owner o1 (live)", "owner-tenant:v1:live:o1"), {
    kind: "applied",
    value: { tenantId: "t_new", adminKey: null },
  });
  answer = { name: "n" };
  assert.equal((await onboardTenant("n", "r")).kind, "transient");
});

test("issueTenantAdminKey issues a router key for the tenant, and a replay without a token is permanent", async (t) => {
  let answer: Record<string, unknown> = { token: "lpk_issued" };
  const seen = withM4(t, () => Response.json(answer, { status: 201 }));
  assert.deepEqual(await issueTenantAdminKey("t 1", "owner-tenant-key:v1:t1:u"), { kind: "applied", value: "lpk_issued" });
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/tenants/t%201/keys");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
    kind: "tenant_admin",
    actor_id: "pymthouse",
    label: "router",
    operation_ref: "owner-tenant-key:v1:t1:u",
  });
  answer = { token: null, replayed: true };
  assert.equal((await issueTenantAdminKey("t1", "r")).kind, "permanent");
});

test("classifies M4 answers: 4xx permanent, 409 conflict, retryable 409/408/429/5xx/network transient", async (t) => {
  const cases: Array<[() => Response, string]> = [
    [() => Response.json({ error: "bad" }, { status: 400 }), "permanent"],
    [() => Response.json({ error: "forbidden" }, { status: 403 }), "permanent"],
    [() => Response.json({ error: "missing" }, { status: 404 }), "permanent"],
    [() => Response.json({ error: "extra field" }, { status: 422 }), "permanent"],
    [() => Response.json({ error: "reused", code: "operation_conflict" }, { status: 409 }), "conflict"],
    [() => Response.json({ error: "running", code: "operation_in_progress" }, { status: 409, headers: { "Retry-After": "2" } }), "transient"],
    [() => Response.json({ error: "slow" }, { status: 408 }), "transient"],
    [() => Response.json({ error: "busy" }, { status: 429 }), "transient"],
    [() => new Response("boom", { status: 500 }), "transient"],
    [() => new Response("down", { status: 503 }), "transient"],
  ];
  let current = cases[0][0];
  withM4(t, () => current());
  for (const [respond, kind] of cases) {
    current = respond;
    const result = await fundGrant("tenant_1", 1n, "r");
    assert.equal(result.kind, kind, `status ${respond().status}`);
  }
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  assert.equal((await fundGrant("tenant_1", 1n, "r")).kind, "transient");
});

test("missing configuration is transient and makes no request", async (t) => {
  const seen = withM4(t, () => new Response(null, { status: 204 }));
  delete process.env.M4_ADMIN_TOKEN;
  assert.equal((await fundGrant("tenant_1", 1n, "r")).kind, "transient");
  process.env.M4_ADMIN_TOKEN = "x";
  process.env.M4_PRIVATE_URL = "http://m4.invalid/some/path";
  assert.equal((await fundGrant("tenant_1", 1n, "r")).kind, "transient");
  assert.equal(seen.length, 0);
});

test("an identifier that is not one path segment is refused without a request", async (t) => {
  const seen = withM4(t, () => new Response(null, { status: 204 }));
  assert.equal((await fundGrant("../admin", 1n, "r")).kind, "permanent");
  assert.equal((await getActor("tenant_1", "a/b")).kind, "permanent");
  assert.equal(seen.length, 0);
});

test("formats micros as a six-place USD decimal", () => {
  assert.equal(formatUsdMicros(20_000_000n), "20.000000");
  assert.equal(formatUsdMicros(1n), "0.000001");
});

test("getWalletReport reads the wallet as stated, converting nothing", async (t) => {
  const seen = withM4(t, () =>
    Response.json({
      escrow: [
        {
          chain_id: "42161",
          contract_address: "0xa8bB618B1520E284046F3dFc448851A1Ff26e41B",
          sender: "0x0000000000000000000000000000000000000001",
          deposit: { amount: "1.250000000000000001", currency: "ETH" },
          reserve: { amount: "0.5", currency: "ETH" },
          confirmed_through_block: 301,
        },
      ],
      unspent_grants: [{ unspent: { amount: "412.75", currency: "USD" }, grants: 9 }],
      signer: { ready: false, reason: "unavailable" },
    }),
  );
  assert.deepEqual(await getWalletReport(), {
    kind: "applied",
    value: {
      escrow: [
        {
          chainId: "42161",
          contractAddress: "0xa8bB618B1520E284046F3dFc448851A1Ff26e41B",
          sender: "0x0000000000000000000000000000000000000001",
          deposit: { amount: "1.250000000000000001", currency: "ETH" },
          reserve: { amount: "0.5", currency: "ETH" },
          confirmedThroughBlock: 301,
        },
      ],
      unspentGrants: [{ unspent: { amount: "412.75", currency: "USD" }, grants: 9 }],
      signer: { ready: false, reason: "unavailable" },
    },
  });
  assert.equal(seen[0].url.pathname, "/v1/clearinghouse/wallet");
  assert.equal(seen[0].init.method, "GET");
});

test("getWalletReport keeps an escrow list the provider does not follow empty, and refuses a half-readable report", async (t) => {
  let answer: unknown = { escrow: [], unspent_grants: [], signer: { ready: true, reason: null } };
  withM4(t, () => Response.json(answer));
  assert.deepEqual(await getWalletReport(), {
    kind: "applied",
    value: { escrow: [], unspentGrants: [], signer: { ready: true, reason: null } },
  });
  answer = { escrow: [{ chain_id: "42161" }], unspent_grants: [], signer: { ready: true } };
  assert.equal((await getWalletReport()).kind, "transient");
});

test("getWalletReport is a permanent 404 where the clearinghouse has no wallet route", async (t) => {
  withM4(t, () => Response.json({ error: "Not Found" }, { status: 404 }));
  const read = await getWalletReport();
  assert.equal(read.kind, "permanent");
  assert.equal(read.kind === "permanent" && read.status, 404);
});
