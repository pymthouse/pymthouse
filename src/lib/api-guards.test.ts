/**
 * The one answer every bearer guard gives for a credential that admits nobody
 * (docs/adr-resource-server.md): 401 with the RFC 6750 challenge when it is
 * missing or bad, 503 — never 401 — when it could not be verified.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { bearerCredentialFailure } from "@/lib/api-guards";
import { BEARER_CHALLENGE } from "@/lib/oidc/resource-server";

test("a missing credential is a 401 with the challenge", () => {
  const failure = bearerCredentialFailure(null);
  assert.equal(failure.response.status, 401);
  assert.equal(failure.response.headers.get("WWW-Authenticate"), BEARER_CHALLENGE);
});

test("a bad credential is a 401 with the challenge", () => {
  const failure = bearerCredentialFailure({ status: "invalid", reason: "expired" });
  assert.equal(failure.response.status, 401);
  assert.equal(failure.response.headers.get("WWW-Authenticate"), BEARER_CHALLENGE);
});

test("a credential that could not be verified is a 503, not a 401", () => {
  const failure = bearerCredentialFailure({
    status: "unavailable",
    reason: "the signing keys cannot be read",
  });
  assert.equal(failure.response.status, 503);
  assert.equal(failure.response.headers.get("WWW-Authenticate"), null);
});
