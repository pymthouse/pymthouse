import assert from "node:assert/strict";

import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";

import { getIssuer } from "@/lib/oidc/issuer-urls";
import { ensureSigningKey } from "@/lib/oidc/jwks";
import { signRouterToken } from "@/lib/oidc/mint-router-token";
import { test } from "@/test-utils/db-guard";

test("a router token is an at+jwt for the router audience, signed with the issuer's key", async (t) => {
  const previous = process.env.ROUTER_TOKEN_AUDIENCE;
  process.env.ROUTER_TOKEN_AUDIENCE = "https://router.example.test";
  t.after(() => {
    if (previous === undefined) delete process.env.ROUTER_TOKEN_AUDIENCE;
    else process.env.ROUTER_TOKEN_AUDIENCE = previous;
  });
  const iat = Math.floor(Date.now() / 1000);
  const token = await signRouterToken({
    sub: "eu_1",
    tenant_id: "t_1",
    client_id: "app_1",
    external_user_id: "u1",
    billing_subject_key: "sbx_eu_1",
    scope: "discover jobs.run",
    iat,
    exp: iat + 900,
  });
  const key = await ensureSigningKey();
  assert.deepEqual(decodeProtectedHeader(token), { alg: "RS256", kid: key.kid, typ: "at+jwt" });
  const { payload } = await jwtVerify(token, key.publicKey, {
    issuer: getIssuer(),
    audience: "https://router.example.test",
    typ: "at+jwt",
  });
  assert.equal(payload.sub, "eu_1");
  assert.equal(payload.tenant_id, "t_1");
  assert.equal(payload.billing_subject_key, "sbx_eu_1");
  assert.equal(typeof decodeJwt(token).jti, "string");
  assert.equal(payload.nbf, iat);
});
