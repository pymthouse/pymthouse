import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { v4 as uuidv4 } from "uuid";

import { run } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createAppUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import { db } from "@/db/index";
import { apiKeys } from "@/db/schema";
import {
  formatCompositeApiKey,
  resolveActiveAppApiKeyFromBearer,
} from "@/lib/app-api-keys";
import {
  authenticateEndUser,
  authenticateEndUserOutcome,
  endUserSubjectOverrideError,
} from "@/lib/auth/end-user";
import { getIssuer } from "@/lib/oidc/issuer-urls";
import { ACCESS_TOKEN_JWT_TYP, ensureSigningKey } from "@/lib/oidc/jwks";
import { hashToken } from "@/lib/token-hash";

const OTHER_CLIENT_ID = "app_otherclientid0000000001";

async function mintEndUserJwt(input: {
  publicClientId: string;
  sub: string;
  claims?: Record<string, unknown>;
  audience?: string;
}): Promise<string> {
  const issuer = getIssuer();
  const keyPair = await ensureSigningKey();
  const nowSeconds = Math.floor(Date.now() / 1000);
  return new SignJWT({
    client_id: input.publicClientId,
    ...input.claims,
  })
    .setProtectedHeader({
      alg: "RS256",
      kid: keyPair.kid,
      typ: ACCESS_TOKEN_JWT_TYP,
    })
    .setIssuer(issuer)
    .setAudience(input.audience ?? issuer)
    .setSubject(input.sub)
    .setJti(uuidv4())
    .setIssuedAt(nowSeconds)
    .setNotBefore(nowSeconds)
    .setExpirationTime(nowSeconds + 300)
    .sign(keyPair.privateKey);
}

test("endUserSubjectOverrideError rejects userId and externalUserId", () => {
  for (const key of ["userId", "externalUserId", "external_user_id"]) {
    const params = new URLSearchParams({ [key]: "someone-else" });
    const res = endUserSubjectOverrideError(params, "usage");
    assert.ok(res);
    assert.equal(res.status, 400);
  }
  assert.equal(endUserSubjectOverrideError(new URLSearchParams(), "usage"), null);
});

run("resolveActiveAppApiKeyFromBearer accepts composite and bare keys", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));

  const externalUserId = `user-${randomUUID()}`;
  const appUser = await createAppUser({
    clientId: app.clientId,
    externalUserId,
  });
  const bare = `pmth_${randomUUID().replaceAll("-", "")}${"1".repeat(32)}`;
  await db.insert(apiKeys).values({
    id: `key-${randomUUID()}`,
    keyHash: hashToken(bare),
    clientId: app.clientId,
    appUserId: appUser.id,
    label: "end-user key",
    status: "active",
  });

  const composite = formatCompositeApiKey(app.clientId, bare);
  const fromComposite = await resolveActiveAppApiKeyFromBearer(composite);
  assert.ok(fromComposite);
  assert.equal(fromComposite?.externalUserId, externalUserId);
  assert.equal(fromComposite?.publicClientId, app.clientId);

  const fromBare = await resolveActiveAppApiKeyFromBearer(bare);
  assert.ok(fromBare);
  assert.equal(fromBare?.externalUserId, externalUserId);
});

run("authenticateEndUser resolves bare Bearer to end-user identity", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));

  const externalUserId = `user-${randomUUID()}`;
  const appUser = await createAppUser({
    clientId: app.clientId,
    externalUserId,
  });
  const bare = `pmth_${randomUUID().replaceAll("-", "")}${"2".repeat(32)}`;
  await db.insert(apiKeys).values({
    id: `key-${randomUUID()}`,
    keyHash: hashToken(bare),
    clientId: app.clientId,
    appUserId: appUser.id,
    label: "end-user key",
    status: "active",
  });

  const auth = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${bare}` },
    }),
  );
  assert.ok(auth);
  assert.equal(auth?.externalUserId, externalUserId);
  assert.equal(auth?.publicClientId, app.clientId);
  assert.equal(auth?.developerAppId, app.clientId);

  const mismatched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${OTHER_CLIENT_ID}/me/usage`, {
      headers: { Authorization: `Bearer ${bare}` },
    }),
    { expectedPublicClientId: OTHER_CLIENT_ID },
  );
  assert.equal(mismatched, null);

  const matched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${bare}` },
    }),
    { expectedPublicClientId: app.clientId },
  );
  assert.ok(matched);
  assert.equal(matched?.publicClientId, app.clientId);
});

run("authenticateEndUser resolves composite Bearer to end-user identity", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));

  const externalUserId = `user-${randomUUID()}`;
  const appUser = await createAppUser({
    clientId: app.clientId,
    externalUserId,
  });
  const bare = `pmth_${randomUUID().replaceAll("-", "")}${"3".repeat(32)}`;
  await db.insert(apiKeys).values({
    id: `key-${randomUUID()}`,
    keyHash: hashToken(bare),
    clientId: app.clientId,
    appUserId: appUser.id,
    label: "end-user key",
    status: "active",
  });

  const composite = formatCompositeApiKey(app.clientId, bare);
  const auth = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${composite}` },
    }),
    { expectedPublicClientId: app.clientId },
  );
  assert.ok(auth);
  assert.equal(auth?.externalUserId, externalUserId);
  assert.equal(auth?.publicClientId, app.clientId);
  assert.equal(auth?.developerAppId, app.clientId);
});

test("authenticateEndUser returns null without Authorization", async () => {
  const auth = await authenticateEndUser(
    new Request("http://localhost/api/v1/apps/app_x/me/usage"),
  );
  assert.equal(auth, null);
});

run("authenticateEndUser rejects mismatched expectedPublicClientId for signer JWT", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));

  const externalUserId = `user-${randomUUID()}`;
  await createAppUser({
    clientId: app.clientId,
    externalUserId,
  });

  const token = await mintEndUserJwt({
    publicClientId: app.clientId,
    sub: externalUserId,
    claims: {
      external_user_id: externalUserId,
      user_type: "external_user",
      scope: "sign:job",
    },
  });

  const matched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { expectedPublicClientId: app.clientId },
  );
  assert.ok(matched);
  assert.equal(matched?.externalUserId, externalUserId);
  assert.equal(matched?.publicClientId, app.clientId);

  const mismatched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${OTHER_CLIENT_ID}/me/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { expectedPublicClientId: OTHER_CLIENT_ID },
  );
  assert.equal(mismatched, null);
});

run("authenticateEndUser rejects mismatched expectedPublicClientId for subject access token", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));

  const externalUserId = `user-${randomUUID()}`;
  const appUser = await createAppUser({
    clientId: app.clientId,
    externalUserId,
  });

  const token = await mintEndUserJwt({
    publicClientId: app.clientId,
    sub: appUser.id,
    claims: {
      user_type: "app_user",
      scope: "openid",
    },
  });

  const matched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { expectedPublicClientId: app.clientId },
  );
  assert.ok(matched);
  assert.equal(matched?.externalUserId, externalUserId);
  assert.equal(matched?.publicClientId, app.clientId);

  const mismatched = await authenticateEndUser(
    new Request(`http://localhost/api/v1/apps/${OTHER_CLIENT_ID}/me/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { expectedPublicClientId: OTHER_CLIENT_ID },
  );
  assert.equal(mismatched, null);
});

test("authenticateEndUserOutcome is null without a credential and invalid for a bad one", async () => {
  const none = await authenticateEndUserOutcome(
    new Request("http://localhost/api/v1/apps/app_x/me/usage"),
  );
  assert.equal(none, null);

  const bad = await authenticateEndUserOutcome(
    new Request("http://localhost/api/v1/apps/app_x/me/usage", {
      headers: { Authorization: "Bearer not.a.token" },
    }),
  );
  assert.equal(bad?.status, "invalid");
});

run("a resource-audience subject token resolves from its verified payload", async (t) => {
  // A token minted for the Builder resource (RFC 8707) passes the resource
  // server; identity must come from that payload, not from the token-exchange
  // grant's issuer-only verifier.
  const resource = "https://pymthouse.test/api/v1";
  const previous = process.env.BUILDER_API_RESOURCE;
  process.env.BUILDER_API_RESOURCE = resource;
  t.after(() => {
    if (previous === undefined) delete process.env.BUILDER_API_RESOURCE;
    else process.env.BUILDER_API_RESOURCE = previous;
  });

  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(() => cleanupTestApp(app));
  const externalUserId = `user-${randomUUID()}`;
  const appUser = await createAppUser({ clientId: app.clientId, externalUserId });

  const token = await mintEndUserJwt({
    publicClientId: app.clientId,
    sub: appUser.id,
    audience: resource,
    claims: { user_type: "app_user", scope: "openid" },
  });

  const outcome = await authenticateEndUserOutcome(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/me/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { expectedPublicClientId: app.clientId },
  );
  assert.equal(outcome?.status, "valid");
  if (outcome?.status !== "valid") return;
  assert.equal(outcome.auth.externalUserId, externalUserId);
});
