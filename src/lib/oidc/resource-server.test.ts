/**
 * The resource server's JWT policy (docs/adr-resource-server.md), mirroring
 * the builder-core suite it interoperates with: an ID token is not an API
 * credential, required claims are required, sender-constrained tokens are
 * refused, an over-long lifetime is refused, and an unreachable key source
 * is unavailable — never a silently accepted token or a 401.
 *
 * Runs without a database: the key set, token store and session store are
 * injected through the verifier's seams.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";

import { getIssuer } from "@/lib/oidc/issuer-urls";
import {
  readBearerToken,
  resolvePublicAppId,
  verifyBearerCredential,
  verifyOpaqueOidcAccessToken,
  verifyResourceServerJwt,
  type StoredAccessToken,
} from "@/lib/oidc/resource-server";

const issuer = getIssuer();

async function makeKey(kid = "test-kid") {
  const { publicKey, privateKey } = await generateKeyPair("RS256", {
    modulusLength: 2048,
    extractable: true,
  });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const jwks: JSONWebKeySet = { keys: [jwk] };
  const loader = async () => jwks;
  return { privateKey, kid, loader };
}

type TokenOptions = {
  typ?: string | null;
  audience?: string | string[];
  subject?: string;
  clientId?: string;
  jti?: string | null;
  iat?: number;
  lifetime?: number;
  scope?: string;
  cnf?: Record<string, unknown>;
};

async function mintToken(
  key: Awaited<ReturnType<typeof makeKey>>,
  options: TokenOptions = {},
) {
  const now = options.iat ?? Math.floor(Date.now() / 1000);
  const lifetime = options.lifetime ?? 900;
  const header: Record<string, unknown> = { alg: "RS256", kid: key.kid };
  if (options.typ !== null) {
    header.typ = options.typ ?? "at+jwt";
  }
  let builder = new SignJWT({
    scope: options.scope ?? "users:read",
    ...(options.clientId !== undefined ? { client_id: options.clientId } : {}),
    ...(options.cnf !== undefined ? { cnf: options.cnf } : {}),
  })
    .setProtectedHeader(header as { alg: "RS256"; kid: string; typ?: string })
    .setIssuer(issuer)
    .setAudience(options.audience ?? issuer)
    .setSubject(options.subject ?? "eu_test")
    .setIssuedAt(now)
    .setExpirationTime(now + lifetime);
  if (options.jti !== null) {
    builder = builder.setJti(options.jti ?? "jti_test");
  }
  return builder.sign(key.privateKey);
}

test("a valid at+jwt access token verifies and maps to auth", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { clientId: "app_test", jti: "jti_1" });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "valid");
  if (outcome.status !== "valid") return;
  assert.equal(outcome.auth.userId, "eu_test");
  assert.equal(outcome.auth.appId, "app_test");
  assert.equal(outcome.auth.sessionId, "jti_1");
  assert.equal(outcome.auth.scopes, "users:read");
  assert.equal(outcome.auth.source, "oidc");
});

test("an ID token (typ JWT) is not an API credential", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { typ: "JWT" });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
  if (outcome.status !== "invalid") return;
  assert.match(outcome.reason, /at\+jwt/);
});

test("a token with no typ is refused", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { typ: null });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
});

test("a token without jti is refused", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { jti: null });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
  if (outcome.status !== "invalid") return;
  assert.match(outcome.reason, /jti/);
});

test("a sender-constrained (cnf) token is refused", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { cnf: { jkt: "thumb" } });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
  if (outcome.status !== "invalid") return;
  assert.match(outcome.reason, /cnf/);
});

test("a token whose lifetime exceeds the cap is refused", async () => {
  const key = await makeKey();
  const previous = process.env.RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S;
  process.env.RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S = "60";
  try {
    const token = await mintToken(key, { lifetime: 120 });
    const outcome = await verifyResourceServerJwt(token, key.loader);
    assert.equal(outcome.status, "invalid");
    if (outcome.status !== "invalid") return;
    assert.match(outcome.reason, /lifetime/);
  } finally {
    if (previous === undefined) delete process.env.RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S;
    else process.env.RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S = previous;
  }
});

test("a token for another audience is refused", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { audience: "https://other-resource.example.test" });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
});

test("an expired token is refused", async () => {
  const key = await makeKey();
  const now = Math.floor(Date.now() / 1000);
  const token = await mintToken(key, { iat: now - 7200, lifetime: 3600 });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
  if (outcome.status !== "invalid") return;
  assert.match(outcome.reason, /expired/);
});

test("a token signed with another key is refused", async () => {
  const mine = await makeKey("kid-a");
  const theirs = await makeKey("kid-b");
  const token = await mintToken(theirs);
  const outcome = await verifyResourceServerJwt(token, mine.loader);
  assert.equal(outcome.status, "invalid");
  if (outcome.status !== "invalid") return;
  assert.match(outcome.reason, /signature|key/i);
});

test("a key source that cannot be read is unavailable, not a bad credential", async () => {
  const key = await makeKey();
  const token = await mintToken(key);
  // The production loader fails with a database error, not a jose error.
  const outcome = await verifyResourceServerJwt(token, async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  });
  assert.equal(outcome.status, "unavailable");
});

test("a key set jose cannot use is unavailable", async () => {
  const key = await makeKey();
  const token = await mintToken(key);
  const outcome = await verifyResourceServerJwt(token, async () => ({}) as JSONWebKeySet);
  assert.equal(outcome.status, "unavailable");
});

test("a header whose typ is not a string is invalid, not a crash", async () => {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = `${part({ alg: "RS256", typ: 123 })}.${part({ sub: "x" })}.c2ln`;
  const outcome = await verifyResourceServerJwt(token, async () => {
    throw new Error("the key source must not be read for a refused header");
  });
  assert.equal(outcome.status, "invalid");
});

test("a session store that cannot be read is unavailable", async () => {
  const outcome = await verifyBearerCredential("pmth_0123456789abcdef", async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  });
  assert.equal(outcome.status, "unavailable");
});

function withAudienceCutoff<T>(resource: string | undefined, run: () => Promise<T>): Promise<T> {
  const previousAud = process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
  const previousRes = process.env.BUILDER_API_RESOURCE;
  process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = "0";
  if (resource === undefined) delete process.env.BUILDER_API_RESOURCE;
  else process.env.BUILDER_API_RESOURCE = resource;
  return run().finally(() => {
    if (previousAud === undefined) delete process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
    else process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = previousAud;
    if (previousRes === undefined) delete process.env.BUILDER_API_RESOURCE;
    else process.env.BUILDER_API_RESOURCE = previousRes;
  });
}

const storedToken = (fields: Partial<StoredAccessToken> = {}) => async () => ({
  accountId: "user_1",
  clientId: "app_1",
  scope: "openid users:read",
  jti: "opaque_jti",
  ...fields,
});

test("a stored opaque token maps to auth during the migration window", async () => {
  const outcome = await verifyOpaqueOidcAccessToken("opaque_token", storedToken());
  assert.equal(outcome.status, "valid");
  if (outcome.status !== "valid") return;
  assert.equal(outcome.auth.userId, "user_1");
  assert.equal(outcome.auth.scopes, "openid,users:read");
});

test("a token store that cannot be read is unavailable", async () => {
  const outcome = await verifyOpaqueOidcAccessToken("opaque_token", async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  });
  assert.equal(outcome.status, "unavailable");
});

test("an unknown opaque token is invalid", async () => {
  const outcome = await verifyOpaqueOidcAccessToken("opaque_token", async () => undefined);
  assert.equal(outcome.status, "invalid");
});

test("a sender-constrained opaque token is refused", async () => {
  const outcome = await verifyOpaqueOidcAccessToken(
    "opaque_token",
    storedToken({ isSenderConstrained: () => true }),
  );
  assert.equal(outcome.status, "invalid");
});

test("after the window, an opaque token must name the resource", async () => {
  const resource = "https://pymthouse.com/api/v1";
  await withAudienceCutoff(resource, async () => {
    const unbound = await verifyOpaqueOidcAccessToken("opaque_token", storedToken());
    assert.equal(unbound.status, "invalid");
    const issuerBound = await verifyOpaqueOidcAccessToken(
      "opaque_token",
      storedToken({ aud: issuer }),
    );
    assert.equal(issuerBound.status, "invalid");
    const resourceBound = await verifyOpaqueOidcAccessToken(
      "opaque_token",
      storedToken({ aud: resource }),
    );
    assert.equal(resourceBound.status, "valid");
  });
});

test("after the window with the default resource, an opaque token still passes", async () => {
  await withAudienceCutoff(undefined, async () => {
    const outcome = await verifyOpaqueOidcAccessToken("opaque_token", storedToken());
    assert.equal(outcome.status, "valid");
  });
});

test("the issuer audience is accepted during the migration window", async () => {
  const key = await makeKey();
  const previous = process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
  delete process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
  try {
    const token = await mintToken(key, { audience: issuer });
    const outcome = await verifyResourceServerJwt(token, key.loader);
    assert.equal(outcome.status, "valid");
  } finally {
    if (previous !== undefined) process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = previous;
  }
});

test("after the window, only the resource audience is accepted", async () => {
  const key = await makeKey();
  const previousAud = process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
  const previousRes = process.env.BUILDER_API_RESOURCE;
  process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = "0";
  process.env.BUILDER_API_RESOURCE = "https://pymthouse.com/api/v1";
  try {
    const issuerToken = await mintToken(key, { audience: issuer });
    const refused = await verifyResourceServerJwt(issuerToken, key.loader);
    assert.equal(refused.status, "invalid");
    if (refused.status !== "invalid") return;
    assert.match(refused.reason, /audience/);

    const resourceToken = await mintToken(key, {
      audience: "https://pymthouse.com/api/v1",
    });
    const accepted = await verifyResourceServerJwt(resourceToken, key.loader);
    assert.equal(accepted.status, "valid");
  } finally {
    if (previousAud === undefined) delete process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
    else process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = previousAud;
    if (previousRes === undefined) delete process.env.BUILDER_API_RESOURCE;
    else process.env.BUILDER_API_RESOURCE = previousRes;
  }
});

test("after the window with the default resource, issuer-audience tokens still pass", async () => {
  // BUILDER_API_RESOURCE unset: the resource IS the issuer, so a token for it
  // is an issuer-audience token and the window flag alone decides.
  const key = await makeKey();
  const previousAud = process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
  const previousRes = process.env.BUILDER_API_RESOURCE;
  process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = "0";
  delete process.env.BUILDER_API_RESOURCE;
  try {
    const token = await mintToken(key, { audience: issuer });
    const outcome = await verifyResourceServerJwt(token, key.loader);
    assert.equal(outcome.status, "valid");
  } finally {
    if (previousAud === undefined) delete process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD;
    else process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD = previousAud;
    if (previousRes !== undefined) process.env.BUILDER_API_RESOURCE = previousRes;
  }
});

test("a scope space list is normalized to commas", async () => {
  const key = await makeKey();
  const token = await mintToken(key, { scope: "users:read users:write" });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "valid");
  if (outcome.status !== "valid") return;
  assert.equal(outcome.auth.scopes, "users:read,users:write");
});

test("an unreadable token is invalid, not a crash", async () => {
  const outcome = await verifyResourceServerJwt("not-a-token");
  assert.equal(outcome.status, "invalid");
});
test("a token issued in the future is refused, however short its lifetime", async () => {
  const key = await makeKey();
  const nextYear = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  const token = await mintToken(key, { iat: nextYear, lifetime: 900 });
  const outcome = await verifyResourceServerJwt(token, key.loader);
  assert.equal(outcome.status, "invalid");
  assert.match(outcome.status === "invalid" ? outcome.reason : "", /issued in the future/);
});

test("a header whose alg is not a string is invalid, not a crash", async () => {
  const key = await makeKey();
  const header = Buffer.from(JSON.stringify({ alg: { toString: null }, typ: "at+jwt" })).toString("base64url");
  const outcome = await verifyResourceServerJwt(`${header}.e30.sig`, key.loader);
  assert.equal(outcome.status, "invalid");
});

test("the bearer scheme is matched without case, and the token is left as sent", () => {
  const read = (authorization: string) => readBearerToken({ headers: new Headers({ authorization }) });
  assert.equal(read("Bearer AbC"), "AbC");
  assert.equal(read("bearer AbC"), "AbC");
  assert.equal(read("BEARER AbC"), "AbC");
  assert.equal(read("Basic AbC"), null);
});

const validFor = (appId: string | null) =>
  ({
    status: "valid",
    auth: { userId: null, endUserId: null, appId, sessionId: "jti", scopes: "users:write", tokenHash: "", source: "oidc" },
  }) as const;

test("an M2M client's token is the credential of its app's public client", async () => {
  const outcome = await resolvePublicAppId(validFor("m2m_abc"), async (id) => {
    assert.equal(id, "m2m_abc");
    return { publicClientId: "app_abc" };
  });
  assert.equal(outcome.status === "valid" ? outcome.auth.appId : null, "app_abc");
});

test("a public client's token and an unlinked M2M client's keep their own id", async () => {
  const never = async () => assert.fail("a public client is not looked up");
  const publicClient = await resolvePublicAppId(validFor("app_abc"), never);
  assert.equal(publicClient.status === "valid" ? publicClient.auth.appId : null, "app_abc");
  const unlinked = await resolvePublicAppId(validFor("m2m_abc"), async () => null);
  assert.equal(unlinked.status === "valid" ? unlinked.auth.appId : null, "m2m_abc");
});

test("an app lookup that cannot be read is unavailable, not a bad credential", async () => {
  const outcome = await resolvePublicAppId(validFor("m2m_abc"), async () => {
    throw new Error("database is down");
  });
  assert.equal(outcome.status, "unavailable");
});
