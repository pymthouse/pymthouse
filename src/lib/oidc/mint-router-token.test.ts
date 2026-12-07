import assert from "node:assert/strict";
import test from "node:test";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { AppTenantError } from "@/lib/clearinghouse/app-tenants";
import { EndUserAlreadyAllotted } from "@/lib/clearinghouse/end-user-allocations";
import { SIGN_MINT_USER_TOKEN_SCOPE } from "@/lib/oidc/scopes";
import { MintUserSignerTokenError } from "@/lib/oidc/mint-user-signer-token";
import {
  handleRouterTokenRequest,
  routerTokenRequest,
  routerTokenTtlSeconds,
  RouterTokenError,
  type RouterTokenClaims,
  type RouterTokenDeps,
} from "@/lib/oidc/mint-router-token";
import type { Worker, WorkerAdminPort } from "@/lib/workers/types";

const AUDIENCE = "https://router.example.test";
const KEY = "app_0123456789abcdef01234567_pmth_secret";
const API_KEY_TYPE = "urn:pymthouse:oauth:token-type:api_key";
const EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const NOW = new Date("2026-12-02T00:00:00Z");
const APP = { developerAppId: "app_1", ownerId: "owner_1", publicClientId: "app_1" };
const BINDING: AppBalanceBinding = {
  appId: "app_1",
  ownerId: "owner_1",
  authority: "m4",
  m4Tenants: { live: null, sandbox: "t_sbx" },
};
/** The platform default app, run by the administrator: every builder's own account is there. */
const BUILDERS = { developerAppId: "app_default", publicClientId: "app_default" };
const BUILDERS_BINDING: AppBalanceBinding = {
  appId: "app_default",
  ownerId: "admin_1",
  authority: "m4",
  m4Tenants: { live: "t_builders", sandbox: null },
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
  allot: async () => assert.fail("the token mint allots through endUserActor"),
};
const WORKER: Worker = { kind: "platform", audience: AUDIENCE, admin: UNUSED_ADMIN };

async function refuseSignJob(): Promise<never> {
  throw new MintUserSignerTokenError("invalid_scope", "M2M client lacks sign:job");
}

function arrange(overrides: Partial<RouterTokenDeps> = {}) {
  const signed: RouterTokenClaims[] = [];
  const paidBy: { developerAppId: string; externalUserId: string }[] = [];
  const audiences: string[] = [];
  const deps: RouterTokenDeps = {
    authenticate: async (id, secret) => id === "m2m_1" && secret === "s",
    apiKey: async (token) =>
      token === KEY ? { developerAppId: "app_1", publicClientId: "app_1", externalUserId: "u1" } : null,
    linkedApp: async (id) => (id === "m2m_1" ? APP : null),
    m2mScopes: async () => new Set([SIGN_MINT_USER_TOKEN_SCOPE]),
    assertOwnerSignJob: async () => undefined,
    isAppUser: async (app, externalUserId) => app === "app_1" && externalUserId === "u1",
    builderAccountApp: async () => BUILDERS,
    builderAccount: async (app, userId) => app === BUILDERS && userId === "owner_1",
    onPaidBy: (payer) => paidBy.push(payer),
    loadBinding: async (appId) => (appId === "app_default" ? BUILDERS_BINDING : BINDING),
    // The default app is live; the developer's app is in sandbox.
    livemode: async (appId) => appId === "app_default",
    worker: async () => WORKER,
    billingIdentity: async ({ externalUserId, stripeLivemode }) => ({
      payerCustomerKey: `subject:${externalUserId}${stripeLivemode ? ":live" : ""}`,
    }),
    adoptRoute: async () => undefined,
    endUserActor: async ({ appId, externalUserId, livemode }) => ({
      tenantId: appId === "app_default" ? `t_builders${livemode ? "" : "_sbx"}` : "t_sbx",
      actorId: `eu_of_${appId}_${externalUserId}`,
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
  return { deps, signed, audiences, paidBy };
}

test("a router token request is client_credentials or an API-key exchange, with a worker as its resource", (t) => {
  withEnv(t, { ROUTER_TOKEN_AUDIENCE: AUDIENCE, ROUTER_ADMIN_URL: "https://worker.example.test", ROUTER_ADMIN_TOKEN: "k" });
  const client = { clientId: "m2m_1", clientSecret: "s" };
  const worker = `resource=${encodeURIComponent(AUDIENCE)}`;
  const ask = (form: string) => routerTokenRequest(new URLSearchParams(form), client);
  assert.deepEqual(ask(`grant_type=client_credentials&${worker}&external_user_id=u1`), {
    grant: "client_credentials",
    ...client,
    externalUserId: "u1",
    resource: [AUDIENCE],
  });
  const exchange = `grant_type=${encodeURIComponent(EXCHANGE)}&subject_token=${KEY}`;
  assert.deepEqual(ask(`${exchange}&subject_token_type=${encodeURIComponent(API_KEY_TYPE)}&${worker}`), {
    grant: "api_key",
    subjectToken: KEY,
    ...client,
    resource: [AUDIENCE],
  });
  // Not a router token: another resource, another subject type (the signer exchanges), another grant
  assert.equal(ask("grant_type=client_credentials&resource=https://other.example.test"), null);
  assert.equal(ask("grant_type=client_credentials&scope=sign:job"), null);
  assert.equal(ask(`${exchange}&subject_token_type=${encodeURIComponent(API_KEY_TYPE)}&resource=https://signer.example.test`), null);
  assert.equal(ask(`${exchange}&subject_token_type=urn:ietf:params:oauth:token-type:access_token&${worker}`), null);
  assert.equal(ask(`grant_type=authorization_code&${worker}`), null);
  withEnv(t, { ROUTER_TOKEN_AUDIENCE: undefined });
  assert.equal(ask(`grant_type=client_credentials&${worker}`), null);
});

test("a user's token names their actor and the app's tenant, with the attribute claims and work scopes", async (t) => {
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: undefined });
  const { deps, signed, audiences } = arrange();
  const answer = await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: " u1 " }, deps);
  assert.deepEqual(answer, {
    access_token: "token",
    token_type: "Bearer",
    expires_in: 900,
    scope: "discover jobs.run jobs.read costs.read events.read",
  });
  const iat = NOW.getTime() / 1000;
  assert.deepEqual(signed, [
    {
      sub: "eu_of_app_1_u1",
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

test("the owner's token is paid from their builder account, the same whichever of their apps asks", async () => {
  const workersAsked: [string, boolean][] = [];
  const { deps, signed, paidBy } = arrange({
    worker: async (ownerId, livemode) => {
      workersAsked.push([ownerId, livemode]);
      return WORKER;
    },
  });
  await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, deps);
  const { iat, exp, ...claims } = signed[0];
  assert.ok(exp > iat);
  assert.deepEqual(claims, {
    sub: "eu_of_app_default_owner_1",
    tenant_id: "t_builders",
    client_id: "app_default",
    external_user_id: "owner_1",
    billing_subject_key: "subject:owner_1:live",
    scope: "discover jobs.run jobs.read costs.read events.read",
  });
  // The tenant is served by the worker of its operator, the default app's owner, on its plane.
  assert.deepEqual(workersAsked, [["admin_1", true]]);
  // Told who paid once the token is signed: the owner's builder account.
  assert.deepEqual(paidBy, [{ developerAppId: "app_default", externalUserId: "owner_1" }]);
  // Work after the response that cannot be scheduled never costs the token.
  const unscheduled = {
    ...deps,
    onPaidBy: () => {
      throw new Error("after() outside a request");
    },
  };
  const minted = await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, unscheduled);
  assert.equal(minted.token_type, "Bearer");

  // Another app of the same owner pays from the same account, even one not on M4.
  const other = arrange({
    linkedApp: async () => ({ developerAppId: "app_2", ownerId: "owner_1", publicClientId: "app_2" }),
    loadBinding: async (appId) => (appId === "app_default" ? BUILDERS_BINDING : { ...BINDING, appId, authority: "openmeter" as const }),
  });
  await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, other.deps);
  assert.deepEqual(other.signed[0].sub, claims.sub);
  assert.deepEqual(other.signed[0].tenant_id, "t_builders");
});

test("the owner's token is refused, before anything is made, unless their builder account is on M4 and active", async () => {
  let worked = 0;
  let accounts = 0;
  const { deps, signed, paidBy } = arrange({
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const refusal = (d: RouterTokenDeps) =>
    handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, d).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
  const noDefaultApp = await refusal({ ...deps, builderAccountApp: async () => null });
  assert.deepEqual([noDefaultApp.code, noDefaultApp.status], ["temporarily_unavailable", 503]);
  const onOpenMeter = await refusal({
    ...deps,
    builderAccount: async () => {
      accounts += 1;
      return true;
    },
    loadBinding: async (appId) => (appId === "app_default" ? { ...BUILDERS_BINDING, authority: "openmeter" as const } : BINDING),
  });
  assert.deepEqual([onOpenMeter.code, onOpenMeter.status], ["invalid_target", 400]);
  assert.match(onOpenMeter.message, /builder account/);
  assert.equal(accounts, 0, "no account is made for a default app on OpenMeter");
  const suspended = await refusal({ ...deps, builderAccount: async () => false });
  assert.deepEqual([suspended.code, suspended.status], ["invalid_request", 400]);
  assert.match(suspended.message, /suspended/);
  assert.equal(worked, 0);
  assert.equal(paidBy.length, 0, "a refused token is paid by no one");
  assert.equal(signed.length, 0);
});

test("an id a developer's app gave its user is that app's, even when it equals the owner's", async () => {
  const { deps, signed } = arrange();
  const asUser = { ...deps, isAppUser: async (app: string, externalUserId: string) => app === "app_1" && externalUserId === "owner_1" };
  await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "owner_1" }, asUser);
  assert.equal(signed[0].sub, "eu_of_app_1_owner_1");
  assert.equal(signed[0].tenant_id, "t_sbx");
  assert.equal(signed[0].client_id, "app_1");
});

test("only an app's M2M client with its secret, on an M4 app, gets a token", async () => {
  const { deps } = arrange();
  const refused = (input: { clientId: string; clientSecret: string }, d = deps) =>
    handleRouterTokenRequest({ grant: "client_credentials", ...input, resource: [AUDIENCE], externalUserId: "u1" }, d).then(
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
  await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: null }, unscoped);
});

test("an actor the router cannot allot yet answers 503 temporarily_unavailable", async () => {
  const { deps, signed } = arrange({
    endUserActor: async () => {
      throw new AppTenantError("clearinghouse_unavailable", "not registered");
    },
  });
  for (const externalUserId of ["u1", null]) {
    const err = await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId }, deps).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
    assert.equal(err.code, "temporarily_unavailable");
    assert.equal(err.status, 503);
  }
  assert.equal(signed.length, 0);
});

test("an actor the worker will never allot is refused with the reason, not asked to try again", async () => {
  const { deps, signed } = arrange({
    endUserActor: async () => {
      throw new EndUserAlreadyAllotted("actor already allotted");
    },
  });
  const err = await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "u1" }, deps).then(
    () => assert.fail("minted"),
    (e: unknown) => e as RouterTokenError,
  );
  assert.deepEqual([err.code, err.status], ["invalid_request", 400]);
  assert.match(err.message, /worker did not make/);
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
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const refusal = async (externalUserId: string | null, d: RouterTokenDeps) =>
    handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId }, d).then(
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
  await handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "u1" }, live.deps);
  assert.equal(live.signed[0].billing_subject_key, "subject:u1:live");
});

test("the token is for the worker that serves the payer's tenant: none, or another one, is refused before any actor is made", async () => {
  let worked = 0;
  const { deps, signed } = arrange({
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const ask = (resource: string[], d: RouterTokenDeps) =>
    handleRouterTokenRequest({ grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource, externalUserId: "u1" }, d).then(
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

test("an app user's API key is exchanged for the same token their app's M2M client would get for them", async (t) => {
  withEnv(t, { ROUTER_TOKEN_TTL_SECONDS: undefined });
  const byKey = arrange();
  const answer = await handleRouterTokenRequest(
    { grant: "api_key", subjectToken: KEY, clientId: "", clientSecret: "", resource: [AUDIENCE] },
    byKey.deps,
  );
  assert.equal(answer.issued_token_type, "urn:ietf:params:oauth:token-type:access_token");
  assert.equal(answer.expires_in, 900);
  const byM2m = arrange();
  await handleRouterTokenRequest(
    { grant: "client_credentials", clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE], externalUserId: "u1" },
    byM2m.deps,
  );
  assert.deepEqual(byKey.signed, byM2m.signed);
  assert.deepEqual(byKey.audiences, [AUDIENCE]);
});

test("an API key is refused before any actor is made: unknown or revoked, wrong client, not M4, another worker", async () => {
  let worked = 0;
  const { deps, signed } = arrange({
    endUserActor: async () => {
      worked += 1;
      return { tenantId: "t", actorId: "a", allocationId: "x" };
    },
  });
  const refusal = (subjectToken: string, more: { clientId?: string; clientSecret?: string; resource?: string[] } = {}, d = deps) =>
    handleRouterTokenRequest(
      { grant: "api_key", subjectToken, clientId: "", clientSecret: "", resource: [AUDIENCE], ...more },
      d,
    ).then(
      () => assert.fail("minted"),
      (e: unknown) => e as RouterTokenError,
    );
  for (const token of ["", "  ", "app_0123456789abcdef01234567_pmth_revoked"]) {
    const err = await refusal(token);
    assert.deepEqual([err.code, err.status], ["invalid_grant", 400]);
  }
  const badClient = await refusal(KEY, { clientId: "m2m_1", clientSecret: "wrong" });
  assert.deepEqual([badClient.code, badClient.status], ["invalid_client", 401]);
  const openmeter = { ...deps, loadBinding: async () => ({ ...BINDING, authority: "openmeter" as const }) };
  assert.equal((await refusal(KEY, {}, openmeter)).code, "invalid_target");
  const other = await refusal(KEY, { resource: ["https://other-worker.example.test"] });
  assert.deepEqual([other.code, other.status], ["invalid_target", 400]);
  assert.equal(worked, 0);
  assert.equal(signed.length, 0);
  // Valid client credentials alongside the key are accepted
  await handleRouterTokenRequest(
    { grant: "api_key", subjectToken: KEY, clientId: "m2m_1", clientSecret: "s", resource: [AUDIENCE] },
    deps,
  );
  assert.equal(signed.length, 1);
});
