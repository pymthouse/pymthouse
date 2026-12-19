/**
 * The OIDC route end to end against Postgres: what PymtHouse does not answer itself reaches
 * node-oidc-provider through the bridge, and the provider's answer comes back with its status,
 * body and security headers.
 */
import assert from "node:assert/strict";

import { NextRequest } from "next/server";

import { test } from "@/test-utils/db-guard";

import { GET, POST } from "./route";

const ORIGIN = "http://localhost:3001/api/v1/oidc";

test("the provider answers its own endpoints through the bridge", async () => {
  const discovery = await GET(new NextRequest(`${ORIGIN}/.well-known/openid-configuration`));
  assert.equal(discovery.status, 200);
  const document = (await discovery.json()) as {
    issuer: string;
    token_endpoint: string;
    resource_indicators_supported?: boolean;
    resources_supported?: string[];
    builder_api_resource?: string;
  };
  assert.ok(document.token_endpoint.endsWith("/token"));
  // The Builder/payments resource is discoverable from the issuer itself (RFC 8707).
  assert.equal(document.resource_indicators_supported, true);
  assert.ok(document.resources_supported?.includes(document.builder_api_resource ?? ""));
  assert.ok(discovery.headers.get("x-content-type-options"), "security headers are set");
});

test("a token request no intercept takes reaches the provider with its form intact", async () => {
  const answer = await POST(
    new NextRequest(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: "no_such_code",
        redirect_uri: "https://app.example.test/cb",
        client_id: "no_such_client",
      }).toString(),
    }),
  );
  // The provider read the form (with the resource added): it knows the grant and refuses the client.
  assert.equal(answer.status, 401);
  assert.equal(((await answer.json()) as { error: string }).error, "invalid_client");
});
