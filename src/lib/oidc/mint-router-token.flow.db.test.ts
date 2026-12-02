/**
 * The router token endpoint with the real wiring, against Postgres: only the network is
 * stubbed (the M4 clearinghouse and the router). An M4 app's M2M client asks for a token for
 * a user PymtHouse has never seen: the owner's tenant is onboarded and registered, the user is
 * allotted through the router and routed for payments, and the token names that actor and tenant.
 */
import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { NextRequest } from "next/server";

import { db } from "@/db/index";
import { randomUUID } from "node:crypto";

import {
  appBillingConfig,
  clearinghousePaymentRoutes,
  endUsers,
  oidcClients,
  ownerClearinghouseTenants,
} from "@/db/schema";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { ensureM2mBackendClient, rotateClientSecret } from "@/lib/oidc/clients";
import { POST } from "@/app/api/v1/oidc/[...oidc]/route";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createAppUser, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

const ROUTER = "http://router.invalid";
const M4 = "http://m4.invalid";
const AUDIENCE = "https://router.example.test";

function withEnv(t: { after: (fn: () => void) => void }, values: Record<string, string>) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/** The clearinghouse and the router, as far as this flow asks them anything. */
function network(t: import("node:test").TestContext) {
  const seen: string[] = [];
  const served: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    seen.push(`${method} ${url.origin}${url.pathname}`);
    const allocation = url.pathname.match(/\/actors\/([^/]+)\/allocation$/);
    if (url.origin === M4 && method === "POST" && url.pathname === "/v1/clearinghouse/tenants") {
      return Response.json({ tenant_id: "t_owner_sbx", name: "n", admin_key: { token: "lpk_first" } }, { status: 201 });
    }
    if (url.origin === M4 && method === "GET" && allocation) {
      const actorId = decodeURIComponent(allocation[1]);
      return Response.json({
        tenant_id: "t_owner_sbx",
        actor_id: actorId,
        allocation_id: `alloc_${actorId}`,
        status: "active",
        currency: "USD",
        grant_id: "t_owner_sbx",
      });
    }
    if (url.origin === ROUTER && url.pathname === "/v1/served-tenants") {
      return Response.json(served.map((tenant_id) => ({ tenant_id, home: false })));
    }
    if (url.origin === ROUTER && method === "PUT") {
      served.push(decodeURIComponent(url.pathname.split("/").at(-1)!));
      return Response.json({ tenant_id: served.at(-1), home: false });
    }
    if (url.origin === ROUTER && method === "POST" && allocation) {
      const actorId = decodeURIComponent(allocation[1]);
      return Response.json(
        { tenant_id: "t_owner_sbx", actor_id: actorId, allocation_id: `alloc_${actorId}` },
        { status: 201 },
      );
    }
    return new Response(null, { status: 404 });
  });
  return { seen, served };
}

async function m4AppWithM2m(t: import("node:test").TestContext, m2mScopes: string[]) {
  withEnv(t, {
    ROUTER_TOKEN_AUDIENCE: AUDIENCE,
    ROUTER_ADMIN_URL: ROUTER,
    ROUTER_ADMIN_TOKEN: "router-admin",
    M4_PRIVATE_URL: M4,
    M4_ADMIN_TOKEN: "m4-admin",
  });
  const app = await seedDeveloperAppWithClient();
  const m2m = await ensureM2mBackendClient({ appInternalId: app.clientId, appDisplayName: "Router flow" });
  assert.ok(m2m);
  t.after(async () => {
    await db.delete(clearinghousePaymentRoutes).where(eq(clearinghousePaymentRoutes.appId, app.clientId));
    await cleanupTestApp(app);
    await db.delete(oidcClients).where(eq(oidcClients.id, m2m.id));
  });
  const secret = await rotateClientSecret(m2m.clientId);
  assert.ok(secret);
  const [row] = await db.select({ scopes: oidcClients.allowedScopes }).from(oidcClients).where(eq(oidcClients.id, m2m.id));
  await db
    .update(oidcClients)
    .set({ allowedScopes: [row.scopes, ...m2mScopes].join(" ") })
    .where(eq(oidcClients.id, m2m.id));
  await setAppBalanceBinding(app.clientId, { authority: "m4" });
  // The sandbox plane, set explicitly: a router token is refused for an app with no billing config.
  await db.insert(appBillingConfig).values({ id: randomUUID(), clientId: app.clientId, stripeLivemode: false });
  return { app, m2m, secret };
}

function tokenRequest(m2m: { clientId: string }, secret: string, externalUserId?: string) {
  const form: Record<string, string> = { grant_type: "client_credentials", resource: AUDIENCE };
  if (externalUserId !== undefined) form.external_user_id = externalUserId;
  return POST(
    new NextRequest("http://localhost:3001/api/v1/oidc/token", {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from([m2m.clientId, secret].join(":")).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

test("an M2M client with its secret but no sign:job gets no owner token, and nothing is made or called", async (t) => {
  const { app, m2m, secret } = await m4AppWithM2m(t, []);
  // The backend client copies the public client's scopes, sign:job among them: take it away.
  const [held] = await db.select({ scopes: oidcClients.allowedScopes }).from(oidcClients).where(eq(oidcClients.id, m2m.id));
  assert.ok(held.scopes.split(" ").includes("sign:job"), "the M2M client starts with sign:job");
  const without = held.scopes.split(" ").filter((scope) => scope !== "sign:job").join(" ");
  await db.update(oidcClients).set({ allowedScopes: without }).where(eq(oidcClients.id, m2m.id));
  const net = network(t);
  const answer = await tokenRequest(m2m, secret);
  assert.equal(answer.status, 400);
  assert.equal(((await answer.json()) as { error: string }).error, "invalid_scope");
  const tenants = await db
    .select()
    .from(ownerClearinghouseTenants)
    .where(eq(ownerClearinghouseTenants.ownerId, app.userId));
  assert.deepEqual(tenants, []);
  const routes = await db.select().from(clearinghousePaymentRoutes).where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  assert.deepEqual(routes, []);
  assert.deepEqual(net.seen, [], "neither the clearinghouse nor the router was called");
});

test("an M4 app's M2M client gets a router token for its user, allotted through the router and routed", async (t) => {
  const { app, m2m, secret } = await m4AppWithM2m(t, ["sign:mint_user_token"]);
  await createAppUser({ clientId: app.clientId, externalUserId: "new-user" });
  const net = network(t);
  const ask = () => tokenRequest(m2m, secret, "new-user");
  const answer = await ask();
  assert.equal(answer.status, 200, await answer.clone().text());
  const body = (await answer.json()) as { access_token: string; expires_in: number; token_type: string };
  assert.equal(body.token_type, "Bearer");

  const [endUser] = await db
    .select({ id: endUsers.id })
    .from(endUsers)
    .where(and(eq(endUsers.appId, app.clientId), eq(endUsers.externalUserId, "new-user")));
  const actorId = `eu_${endUser.id}`;
  const claims = decodeJwt(body.access_token);
  assert.equal(claims.sub, actorId);
  assert.equal(claims.tenant_id, "t_owner_sbx");
  assert.equal(claims.client_id, app.clientId);
  assert.equal(claims.external_user_id, "new-user");
  assert.equal(claims.aud, AUDIENCE);
  assert.equal(typeof claims.billing_subject_key, "string");

  const [tenant] = await db
    .select()
    .from(ownerClearinghouseTenants)
    .where(eq(ownerClearinghouseTenants.ownerId, app.userId));
  assert.equal(tenant.tenantId, "t_owner_sbx");
  assert.ok(tenant.routerRegisteredAt, "registered with the router");
  assert.deepEqual(net.served, ["t_owner_sbx"]);
  const allotted = `POST ${ROUTER}/v1/served-tenants/t_owner_sbx/actors/${actorId}/allocation`;
  assert.equal(net.seen.filter((call) => call === allotted).length, 1);
  // The first token also makes the allocation the user's payment route, verified at M4.
  const [route] = await db
    .select()
    .from(clearinghousePaymentRoutes)
    .where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  assert.deepEqual(
    { payer: route.payerId, livemode: route.livemode, tenant: route.tenantId, actor: route.actorId, allocation: route.allocationId },
    { payer: "new-user", livemode: false, tenant: "t_owner_sbx", actor: actorId, allocation: `alloc_${actorId}` },
  );
  assert.ok(net.seen.includes(`GET ${M4}/v1/clearinghouse/tenants/t_owner_sbx/actors/${actorId}/allocation`));

  // Asked again: the allotment is asked again and replays; nothing is onboarded, registered or routed again.
  const before = net.seen.length;
  const again = await ask();
  assert.equal(again.status, 200);
  assert.equal(decodeJwt(((await again.json()) as { access_token: string }).access_token).sub, actorId);
  assert.deepEqual(net.seen.slice(before), [allotted]);

  // A payment route the app's backend registers never chooses the token's actor, even when it
  // names the owner's, and the token does not replace it.
  await db
    .update(clearinghousePaymentRoutes)
    .set({ actorId: `owner-${app.userId}`, allocationId: `alloc_owner-${app.userId}` })
    .where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  const routed = await ask();
  assert.equal(decodeJwt(((await routed.json()) as { access_token: string }).access_token).sub, actorId);
  const [kept] = await db
    .select({ actor: clearinghousePaymentRoutes.actorId })
    .from(clearinghousePaymentRoutes)
    .where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  assert.equal(kept.actor, `owner-${app.userId}`);
});
