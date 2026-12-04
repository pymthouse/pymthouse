import assert from "node:assert/strict";
import test from "node:test";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { OwnerTenantError } from "@/lib/clearinghouse/owner-tenants";
import { SIGN_MINT_USER_TOKEN_SCOPE } from "@/lib/oidc/scopes";
import { MintUserSignerTokenError } from "@/lib/oidc/mint-user-signer-token";
import {
  handleRouterTokenRequest,
  isRouterTokenRequest,
  routerTokenTtlSeconds,
  RouterTokenError,
  type RouterTokenClaims,
  type RouterTokenDeps,
} from "@/lib/oidc/mint-router-token";
import type { Worker, WorkerAdminPort } from "@/lib/workers/types";

const AUDIENCE = "https://router.example.test";
const NOW = new Date("2026-12-02T00:00:00Z");
const APP = { developerAppId: "app_1", ownerId: "owner_1", publicClientId: "app_1" };
const BINDING: AppBalanceBinding = {
  appId: "app_1",
  ownerId: "owner_1",
  authority: "m4",
  m4Tenants: { live: null, sandbox: "t_sbx" },
};

function withEnv(t: test.TestContext, values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const UNUSED_ADMIN: WorkerAdminPort = {
  served: async () => assert.fail("the token mint reads no served tenants"),
  register: async () => assert.fail("the token mint registers no tenant"),
  allot: async () => assert.fail("the token mint allots through ownerActor and endUserActor"),
};
const WORKER: Worker = { kind: "platform", audience: AUDIENCE, admin: UNUSED_ADMIN };

async function refuseSignJob(): Promise<never> {
  throw new MintUserSignerTokenError("invalid_scope", "M2M client lacks sign:job");
}

function arrange(overrides: Partial<RouterTokenDeps> = {}) {
  const signed: RouterTokenClaims[] = [];
  const audiences: string[] = [];
  const deps: RouterTokenDeps = {
    authenticate: async (id, secret) => id === "m2m_1" && secret === "s",
    linkedApp: async (id) => (id === "m2m_1" ? APP : null),
    m2mScopes: async () => new Set([SIGN_MINT_USER_TOKEN_SCOPE]),
    assertOwnerSignJob: async () => undefined,
    isAppUser: async (_app, externalUserId) => externalUserId === "u1",
    loadBinding: async () => BINDING,
    livemode: async () => false,
    worker: async () => WORKER,
    billingIdentity: async ({ externalUserId, stripeLivemode }) => ({
      payerCustomerKey: `subject:${externalUserId}${stripeLivemode ? ":live" : ""}`,
    }),
    adoptRoute: async () => undefined,
    ownerActor: async (ownerId) => ({ tenantId: "t_sbx", actorId: `owner-${ownerId}` }),
    endUserActor: async ({ externalUserId }) => ({
      tenantId: "t_sbx",
      actorId: `eu_of_${externalUserId}`,
      allocationId: `alloc_of_${externalUserId}`,
    }),
    sign: async (claims, audience) => {
      signed.push(claims);
      audiences.push(audience);
      return "token";
    },
    now: () => NOW,
    ...overrides,
  };
  return { deps, signed, audiences };
}

test("a router token request is client_credentials with a worker as its resource", (t) => {
  withEnv(t, { ROUTER_TOKEN_AUDIENCE: AUDIENCE, ROUTER_ADMIN_URL: "https://worker.example.test", ROUTER_ADMIN_TOKEN: "k" });
  const params = (extra: string) => new URLSearchParams(`grant_type=client_credentials&${extra}`);
  assert.equal(isRouterTokenRequest(params(`resource=${encodeURIComponent(AUDIENCE)}`)), true);
  assert.equal(isRouterTokenRequest(params("resource=https://other.example.test")), false);
  assert.equal(isRouterTokenRequest(params("scope=sign:job")), false);
  withEnv(t, { ROUTER_TOKEN_AUDIENCE: undefined });
  assert.equal(isRouterTokenRequest(params(`resource=${encodeURIComponent(AUDIENCE)}`)), false);
});

test("a user's token names their actor and the owner's tenant, with the attribute claims and work scopes", async (t) => {
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: undefined });
  const { deps, signed, audiences } = arrange();
  const answer = await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: " u1 " }, deps);
  assert.deepEqual(answer, {
    access_token: "token",
    token_type: "Bearer",
    expires_in: 900,
    scope: "discover jobs.run jobs.read costs.read events.read",
  });
  const iat = NOW.getTime() / 1000;
  assert.deepEqual(signed, [
    {
      sub: "eu_of_u1",
      tenant_id: "t_sbx",
      client_id: "app_1",
      external_user_id: "u1",
      billing_subject_key: "subject:u1",
      scope: "discover jobs.run jobs.read costs.read events.read",
      iat,
      exp: iat + 900,
    },
  ]);
  assert.deepEqual(audiences, [AUDIENCE], "signed for the worker that runs the owner's jobs");
});

test("naming no user gives the owner's token", async () => {
  const { deps, signed } = arrange();
  await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, deps);
  assert.equal(signed[0].sub, "owner-owner_1");
  assert.equal(signed[0].external_user_id, "owner_1");
});

test("the owner signed in to their own app is a user like any other: their token spends what their checkout funds", async () => {
  const { deps, signed } = arrange();
  const asUser = { ...deps, isAppUser: async (_app: string, externalUserId: string) => externalUserId === "owner_1" };
  await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "owner_1" }, asUser);
  assert.equal(signed[0].sub, "eu_of_owner_1");
  assert.equal(signed[0].external_user_id, "owner_1");
});

test("only an app's M2M client with its secret, on an M4 app, gets a token", async () => {
  const { deps } = arrange();
  const refused = (input: { clientId: string; clientSecret: string }, d = deps) =>
    handleRouterTokenRequest({ ...input, resource: [AUDIENCE], externalUserId: "u1" }, d).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
  assert.equal((await refused({ clientId: "m2m_1", clientSecret: "wrong" })).status, 401);
  assert.equal((await refused({ clientId: "web_1", clientSecret: "s" }, { ...deps, authenticate: async () => true })).status, 401);
  const openmeter = { ...deps, loadBinding: async () => ({ ...BINDING, authority: "openmeter" as const }) };
  const notM4 = await refused({ clientId: "m2m_1", clientSecret: "s" }, openmeter);
  assert.equal(notM4.code, "invalid_target");
  assert.equal(notM4.status, 400);
  // A user's token needs sign:mint_user_token on the M2M client; the owner's does not.
  const unscoped = { ...deps, m2mScopes: async () => new Set<string>() };
  assert.equal((await refused({ clientId: "m2m_1", clientSecret: "s" }, unscoped)).code, "invalid_scope");
  await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, unscoped);
});

test("an actor the router cannot allot yet answers 503 temporarily_unavailable", async () => {
  const { deps, signed } = arrange({
    endUserActor: async () => {
      throw new OwnerTenantError("clearinghouse_unavailable", "not registered");
    },
    ownerActor: async () => {
      throw new OwnerTenantError("clearinghouse_unavailable", "not registered");
    },
  });
  for (const externalUserId of ["u1", null]) {
    const err = await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId }, deps).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
    assert.equal(err.code, "temporarily_unavailable");
    assert.equal(err.status, 503);
  }
  assert.equal(signed.length, 0);
});

test("the lifetime is configurable within a minute and an hour", (t) => {
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: "7200" });
  assert.equal(routerTokenTtlSeconds(), 3600);
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: "5" });
  assert.equal(routerTokenTtlSeconds(), 60);
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: "nope" });
  assert.equal(routerTokenTtlSeconds(), 900);
});

test("every refusal comes before any actor is made or any token signed", async () => {
  let worked = 0;
  const { deps, signed } = arrange({
    ownerActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a" };
    },
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const refusal = async (externalUserId: string | null, d: RouterTokenDeps) =>
    handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId }, d).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
  // The owner's token without sign:job
  const noSignJob = await refusal(null, { ...deps, assertOwnerSignJob: refuseSignJob });
  assert.deepEqual([noSignJob.code, noSignJob.status], ["invalid_scope", 400]);
  // An empty or unknown user is refused, never taken as the owner
  for (const externalUserId of ["", "  ", "stranger"]) {
    const err = await refusal(externalUserId, deps);
    assert.deepEqual([err.code, err.status], ["invalid_request", 400]);
  }
  // An app with no billing configuration has no plane to assume
  const noPlane = await refusal("u1", { ...deps, livemode: async () => null });
  assert.match(noPlane.message, /billing configuration/);
  assert.equal(worked, 0);
  assert.equal(signed.length, 0);
});

test("the billing subject is read on the plane the tenant was chosen for", async () => {
  const live = arrange({ livemode: async () => true });
  await handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "u1" }, live.deps);
  assert.equal(live.signed[0].billing_subject_key, "subject:u1:live");
});

test("the token is for the worker that runs the owner's jobs: none, or another one, is refused before any actor is made", async () => {
  let worked = 0;
  const { deps, signed } = arrange({
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const ask = (resource: string[], d: RouterTokenDeps) =>
    handleRouterTokenRequest({ clientId: "m2m_1", clientSecret: "s", resource, externalUserId: "u1" }, d).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
  const none = await ask([AUDIENCE], { ...deps, worker: async () => null });
  assert.deepEqual([none.code, none.status], ["temporarily_unavailable", 503]);
  const other = await ask(["https://other-worker.example.test"], deps);
  assert.deepEqual([other.code, other.status], ["invalid_target", 400]);
  assert.match(other.message, /router\.example\.test/);
  assert.equal(worked, 0);
  assert.equal(signed.length, 0);
});
