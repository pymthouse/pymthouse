import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTimeZone } from "@/lib/billing-utils";

/**
 * resolveViewerTimeZone reads the browser timezone cookie through next/headers,
 * which is only available inside a request scope. The pure normalization it
 * applies to the untrusted cookie is what these tests cover; the cookie read
 * and the saved-override precedence are exercised through the dashboard and
 * account tests that drive the real resolver.
 */

test("viewer timezone normalization accepts a canonical cookie value", () => {
  assert.equal(normalizeTimeZone("America/New_York"), "America/New_York");
  assert.equal(normalizeTimeZone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(normalizeTimeZone("UTC"), "UTC");
});

test("viewer timezone normalization rejects an untrusted cookie", () => {
  // Cookies are untrusted input: offsets, junk, and empty fall back to UTC.
  assert.equal(normalizeTimeZone("+05:30"), null);
  assert.equal(normalizeTimeZone("Foo/Bar"), null);
  assert.equal(normalizeTimeZone(""), null);
  assert.equal(normalizeTimeZone(undefined), null);
  assert.equal(normalizeTimeZone(null), null);
});

test("viewer timezone normalization canonicalizes a legacy-cased cookie", () => {
  assert.equal(normalizeTimeZone("america/new_york"), "America/New_York");
});