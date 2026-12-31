/**
 * Phase 2 of docs/adr-resource-server.md: the issuer mints tokens for the
 * Builder/payments resource identifier (RFC 8707 `resource`), advertises it
 * in discovery, and the resource server accepts exactly those audiences —
 * issuer-audience tokens only during the migration window.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import {
  getBuilderApiResource,
  getCanonicalIssuer,
  getIssuer,
  getResourceIndicators,
} from "@/lib/oidc/issuer-urls";
import { verifyResourceServerJwt } from "@/lib/oidc/resource-server";

const issuer = getCanonicalIssuer();

function withEnv<T>(overrides: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("the Builder/payments resource defaults to the issuer", () => {
  return withEnv({ BUILDER_API_RESOURCE: undefined }, async () => {
    assert.equal(getBuilderApiResource(), issuer);
    assert.deepEqual(getResourceIndicators(), [issuer]);
  });
});

test("a configured resource identifier is trimmed and advertised", () => {
  return withEnv(
    { BUILDER_API_RESOURCE: "https://pymthouse.com/api/v1/" },
    async () => {
      assert.equal(getBuilderApiResource(), "https://pymthouse.com/api/v1");
      const indicators = getResourceIndicators();
      assert.deepEqual(indicators, [issuer, "https://pymthouse.com/api/v1"]);
    },
  );
});

test("discovery advertises resource indicators and the Builder resource", async () => {
  const { GET } = await import("@/app/.well-known/openid-configuration/route");
  const response = await GET();
  const document = (await response.json()) as Record<string, unknown>;
  assert.equal(document.resource_indicators_supported, true);
  assert.ok(Array.isArray(document.resources_supported));
  assert.ok((document.resources_supported as string[]).includes(issuer));
  assert.equal(typeof document.builder_api_resource, "string");
});

test("the provider resolves the Builder resource as a known indicator", async () => {
  const { resolveResourceServerInfo } = await import("@/lib/oidc/provider");
  const resource = "https://pymthouse.com/api/v1";

  await withEnv({ BUILDER_API_RESOURCE: resource }, async () => {
    const info = await resolveResourceServerInfo(resource, 3600);
    assert.equal(info.audience, resource);
    assert.equal(info.accessTokenFormat, "jwt");

    const issuerInfo = await resolveResourceServerInfo(issuer, 3600);
    assert.equal(issuerInfo.audience, issuer);

    await assert.rejects(
      () => resolveResourceServerInfo("https://unknown-resource.example.test", 3600),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "InvalidTarget" &&
        /invalid_target/.test(error.message),
    );
  });
});

test("a token minted for the resource passes the verifier during and after the window", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", {
    modulusLength: 2048,
    extractable: true,
  });
  const publicJwk = { ...(await exportJWK(publicKey)), kid: "kid-res", alg: "RS256", use: "sig" };
  const loader = async () => ({ keys: [publicJwk] });

  const resource = "https://pymthouse.com/api/v1";
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ scope: "users:read", client_id: "app_res" })
    .setProtectedHeader({ alg: "RS256", kid: "kid-res", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(resource)
    .setSubject("eu_res")
    .setJti("jti_res")
    .setIssuedAt(now)
    .setExpirationTime(now + 900)
    .sign(privateKey);

  // During the window (default): accepted alongside issuer-audience tokens.
  await withEnv({ RESOURCE_SERVER_ALLOW_ISSUER_AUD: undefined, BUILDER_API_RESOURCE: resource }, async () => {
    const outcome = await verifyResourceServerJwt(token, loader);
    assert.equal(outcome.status, "valid");
  });

  // After the window: still accepted — it names the resource.
  await withEnv({ RESOURCE_SERVER_ALLOW_ISSUER_AUD: "0", BUILDER_API_RESOURCE: resource }, async () => {
    const outcome = await verifyResourceServerJwt(token, loader);
    assert.equal(outcome.status, "valid");
  });

  // After the window, an issuer-audience token is refused.
  const issuerToken = await new SignJWT({ scope: "users:read" })
    .setProtectedHeader({ alg: "RS256", kid: "kid-res", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(issuer)
    .setSubject("eu_iss")
    .setJti("jti_iss")
    .setIssuedAt(now)
    .setExpirationTime(now + 900)
    .sign(privateKey);
  await withEnv({ RESOURCE_SERVER_ALLOW_ISSUER_AUD: "0", BUILDER_API_RESOURCE: resource }, async () => {
    const outcome = await verifyResourceServerJwt(issuerToken, loader);
    assert.equal(outcome.status, "invalid");
  });
});

test("getIssuer stays the OIDC mount path", () => {
  assert.ok(getIssuer().endsWith("/api/v1/oidc"));
});