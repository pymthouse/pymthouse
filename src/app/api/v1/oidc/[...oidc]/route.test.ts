import test from "node:test";
import assert from "node:assert/strict";

import {
  deriveExternalOriginFromHeaders,
  postedForm,
  providerPath,
  resolveRedirectLocation,
  withRequiredResource,
} from "./utils";

test("deriveExternalOriginFromHeaders prefers forwarded host+proto", () => {
  const headers = new Headers({
    "x-forwarded-host": "pymthouse.com",
    "x-forwarded-proto": "https",
  });
  assert.equal(deriveExternalOriginFromHeaders(headers), "https://pymthouse.com");
});

test("deriveExternalOriginFromHeaders handles proxy header chains", () => {
  const headers = new Headers({
    "x-forwarded-host": "pymthouse.com, 127.0.0.1:3001",
    "x-forwarded-proto": "https, http",
  });
  assert.equal(deriveExternalOriginFromHeaders(headers), "https://pymthouse.com");
});

test("resolveRedirectLocation resolves provider relative redirects against external origin", () => {
  const redirect = resolveRedirectLocation("/auth/abc123", "https://pymthouse.com");
  assert.equal(redirect.href, "https://pymthouse.com/api/v1/oidc/auth/abc123");
});

test("resolveRedirectLocation passes absolute URL when origin is in allowed set", () => {
  const allowed = new Set(["https://app.example.com"]);
  const redirect = resolveRedirectLocation(
    "https://app.example.com/callback?code=abc",
    "https://pymthouse.com",
    allowed,
  );
  assert.equal(redirect.href, "https://app.example.com/callback?code=abc");
});

test("resolveRedirectLocation passes server-origin absolute URL when allowed", () => {
  const allowed = new Set(["https://pymthouse.com"]);
  const redirect = resolveRedirectLocation(
    "https://pymthouse.com/api/v1/oidc/auth/uid123",
    "https://pymthouse.com",
    allowed,
  );
  assert.equal(redirect.href, "https://pymthouse.com/api/v1/oidc/auth/uid123");
});

test("resolveRedirectLocation throws when absolute URL origin is not in allowed set", () => {
  const allowed = new Set(["https://pymthouse.com", "https://app.example.com"]);
  assert.throws(
    () => resolveRedirectLocation("https://evil.example.com/steal", "https://pymthouse.com", allowed),
    /Redirect to unregistered origin blocked/,
  );
});

test("resolveRedirectLocation permits absolute URL when no allowedOrigins set provided", () => {
  // No allowed set — backward-compatible permissive behaviour
  const redirect = resolveRedirectLocation("https://any.example.com/cb", "https://pymthouse.com");
  assert.equal(redirect.href, "https://any.example.com/cb");
});

test("providerPath strips the mount point and resolves legacy aliases", () => {
  assert.equal(providerPath("/api/v1/oidc/token"), "/token");
  assert.equal(providerPath("/api/v1/oidc"), "/");
});

test("postedForm reads only a non-empty form-encoded POST", () => {
  const form = (method: string, type: string, body: string) =>
    postedForm(new Request("http://x/", { method, headers: { "content-type": type }, body: method === "GET" ? null : body }), Buffer.from(body));
  assert.equal(form("POST", "application/x-www-form-urlencoded", "grant_type=refresh_token")?.get("grant_type"), "refresh_token");
  assert.equal(form("POST", "application/json", "{}"), null);
  assert.equal(form("POST", "application/x-www-form-urlencoded", ""), null);
  assert.equal(form("GET", "application/x-www-form-urlencoded", "a=b"), null);
});

test("withRequiredResource adds the issuer as the resource of a token-issuing request that names none", () => {
  const body = (s: string) => Buffer.from(s);
  const resourceOf = (out: Buffer | null) => new URLSearchParams(out!.toString()).get("resource");
  const refresh = "grant_type=refresh_token&refresh_token=r";
  assert.ok(resourceOf(withRequiredResource("/token", new URLSearchParams(refresh), body(refresh))));
  assert.ok(resourceOf(withRequiredResource("/device/auth", new URLSearchParams("client_id=c"), body("client_id=c"))));
  // Named already, a grant that needs none, another endpoint, or no form: the body as it came
  const named = "grant_type=refresh_token&resource=https%3A%2F%2Fr";
  assert.equal(withRequiredResource("/token", new URLSearchParams(named), body(named))?.toString(), named);
  const cc = "grant_type=client_credentials";
  assert.equal(withRequiredResource("/token", new URLSearchParams(cc), body(cc))?.toString(), cc);
  assert.equal(withRequiredResource("/auth", new URLSearchParams(refresh), body(refresh))?.toString(), refresh);
  assert.equal(withRequiredResource("/token", null, null), null);
});
