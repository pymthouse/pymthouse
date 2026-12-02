/**
 * The router token endpoint with the real wiring, against Postgres: only the network is
 * stubbed (the M4 clearinghouse and the router). An M4 app's M2M client asks for a token for
 * a user PymtHouse has never seen: the owner's tenant is onboarded and registered, the user is
 * allotted, their route is registered, and the token names that actor and tenant.
 */
import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { NextRequest } from "next/server";

import { db } from "@/db/index";
import { clearinghousePaymentRoutes, endUsers, oidcClients, ownerClearinghouseTenants } from "@/db/schema";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { ensureM2mBackendClient, rotateClientSecret } from "@/lib/oidc/clients";
import { POST } from "@/app/api/v1/oidc/[...oidc]/route";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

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
      return Response.json({ tenant_id: "t_owner_live", name: "n", admin_key: { token: "lpk_first" } }, { status: 201 });
    }
    if (url.origin === M4 && method === "GET" && allocation) {
      const actorId = decodeURIComponent(allocation[1]);
      return Response.json({
        tenant_id: "t_owner_live",
        actor_id: actorId,
        allocation_id: `alloc_${actorId}`,
        status: "active",
        currency: "USD",
        grant_id: "t_owner_live",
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
        { tenant_id: "t_owner_live", actor_id: actorId, allocation_id: `alloc_${actorId}` },
        { status: 201 },
      );
    }
    return new Response(null, { status: 404 });
  });
  return { seen, served };
}

test("an M4 app's M2M client gets a router token for a new user, allotted and routed on the way", async (t) => {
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
    .set({ allowedScopes: `${row.scopes} sign:mint_user_token` })
    .where(eq(oidcClients.id, m2m.id));
  await setAppBalanceBinding(app.clientId, { authority: "m4" });
  const net = network(t);

  const ask = () =>
    POST(
      new NextRequest("http://localhost:3001/api/v1/oidc/token", {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${m2m.clientId}:${secret}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          resource: AUDIENCE,
          external_user_id: "new-user",
        }).toString(),
      }),
    );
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
  assert.equal(claims.tenant_id, "t_owner_live"); // no billing config reads as the live plane
  assert.equal(claims.client_id, app.clientId);
  assert.equal(claims.external_user_id, "new-user");
  assert.equal(claims.aud, AUDIENCE);
  assert.equal(typeof claims.billing_subject_key, "string");

  const [tenant] = await db
    .select()
    .from(ownerClearinghouseTenants)
    .where(eq(ownerClearinghouseTenants.ownerId, app.userId));
  assert.equal(tenant.tenantId, "t_owner_live");
  assert.ok(tenant.routerRegisteredAt, "registered with the router");
  assert.deepEqual(net.served, ["t_owner_live"]);
  const [route] = await db
    .select()
    .from(clearinghousePaymentRoutes)
    .where(eq(clearinghousePaymentRoutes.appId, app.clientId));
  assert.deepEqual(
    { payer: route.payerId, tenant: route.tenantId, actor: route.actorId, allocation: route.allocationId },
    { payer: "new-user", tenant: "t_owner_live", actor: actorId, allocation: `alloc_${actorId}` },
  );

  // Asked again: the route is known, so nothing is onboarded, registered or allotted again.
  const before = net.seen.length;
  assert.equal((await ask()).status, 200);
  assert.deepEqual(net.seen.slice(before), []);
});
