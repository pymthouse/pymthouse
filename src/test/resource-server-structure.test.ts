/**
 * Structural invariant (docs/adr-resource-server.md): the Builder, billing
 * and end-user API surfaces authenticate through ONE resource server —
 * src/lib/oidc/resource-server.ts — and no route verifies a token itself.
 *
 * How to fix a failure here: move the credential check into the boundary
 * module (src/lib/oidc/resource-server.ts) or one of its callers
 * (src/lib/auth.ts, src/lib/api-guards.ts, src/lib/auth/end-user.ts), and
 * let the route read the outcome. Do not add a second verifier.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..");

/** Every route file under the protected surfaces (plus the whole api tree). */
function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...routeFiles(full));
    } else if (entry.isFile() && (entry.name === "route.ts" || entry.name === "route.tsx")) {
      out.push(full);
    }
  }
  return out;
}

const API_ROUTES = routeFiles(join(REPO_ROOT, "src", "app", "api"));

/**
 * Modules allowed to verify JWTs directly. The resource server is the one
 * verifier; the subject-token resolvers verify a token presented AS a grant
 * (RFC 8693 subject_token), which is the issuer's job, not a resource
 * surface's — they keep the non-strict `verifyAccessToken`.
 */
const ALLOWED_JOSE_IMPORTERS = new Set([
  "src/lib/oidc/resource-server.ts",
  "src/lib/oidc/jwks.ts",
  // Issuer-side: verifies a token presented AS an RFC 8693 subject_token
  // (gateway exchange, device approval, signer session exchange). Not a
  // resource surface; keeps the non-strict `verifyAccessToken`.
  "src/lib/oidc/access-token-verify.ts",
  "src/lib/oidc/programmatic-tokens.ts",
  "src/lib/oidc/token-exchange.ts",
  "src/lib/oidc/mint-router-token.ts",
  "src/lib/oidc/mint-user-signer-token.ts",
  "src/lib/signer-dmz-token.ts",
  "src/lib/turnkey-github-oidc.ts",
  "src/lib/oidc/device-token-exchange.ts",
  // JWKS plumbing: fetches, caches and resolves key sets, never tokens.
  "src/lib/oidc/jwks-fetch.ts",
  "src/lib/oidc/local-signer-jwks.ts",
]);

const FORBIDDEN_IMPORT_PATTERNS = [
  /from\s+["']jose["']/,
  /from\s+["']@\/lib\/oidc\/access-token-verify["']/,
  /require\(\s*["']jose["']\s*\)/,
];

test("no route file verifies tokens itself", () => {
  const violations: string[] = [];
  for (const file of API_ROUTES) {
    const rel = file.slice(REPO_ROOT.length + 1);
    const source = readFileSync(file, "utf-8");
    for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
      if (pattern.test(source)) {
        violations.push(`${rel}: imports a token verifier directly`);
        break;
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Route files must not verify tokens themselves. Every credential check on the ` +
      `Builder/billing/end-user surfaces goes through src/lib/oidc/resource-server.ts ` +
      `(via src/lib/auth.ts, src/lib/api-guards.ts, or src/lib/auth/end-user.ts). ` +
      `See docs/adr-resource-server.md.\n` +
      violations.join("\n"),
  );
});

/**
 * Routes that parse the authorization header themselves, with a reason.
 * An empty allow-list is the goal; each entry must say why it cannot use
 * `readBearerToken` and the resource-server guards.
 */
const BEARER_PARSE_ALLOW_LIST: Record<string, string> = {
  // A shared CRON_SECRET compared constant-time, not an OAuth credential;
  // the check lives in src/lib/clearinghouse/cron-auth.ts, not a route.
  "src/app/api/internal/clearinghouse/reconcile/route.ts":
    "CRON_SECRET shared secret via cronBearerAuthorized, not an OAuth credential",
  // Reads a Turnkey wallet session JWT (a separate credential system with
  // its own verifier), not a PymtHouse OAuth access token.
  "src/app/api/v1/end-users/route.ts":
    "Turnkey session JWT via verifyTurnkeySessionJwt, not an OAuth credential",
};

test("no route file parses the bearer header itself", () => {
  const violations: string[] = [];
  const bearerParse = /headers\.get\(\s*["']authorization["']\s*\)/i;
  for (const file of API_ROUTES) {
    const rel = file.slice(REPO_ROOT.length + 1);
    if (rel in BEARER_PARSE_ALLOW_LIST) continue;
    const source = readFileSync(file, "utf-8");
    if (bearerParse.test(source)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Route files must read bearer credentials through readBearerToken / the guards, ` +
      `not parse the authorization header themselves, so every surface applies the ` +
      `one resource-server policy. Add an entry to BEARER_PARSE_ALLOW_LIST with a ` +
      `reason only for a non-OAuth credential system. See docs/adr-resource-server.md.\n` +
      `Offenders:\n${violations.join("\n")}`,
  );
});

test("the boundary modules import jose only through the resource server", () => {
  // src/lib/auth.ts and friends must not reach for jose directly.
  const boundaryFiles = [
    "src/lib/auth.ts",
    "src/lib/api-guards.ts",
    "src/lib/auth/end-user.ts",
    "src/lib/admin-auth.ts",
  ];
  const violations: string[] = [];
  for (const rel of boundaryFiles) {
    const source = readFileSync(join(REPO_ROOT, rel), "utf-8");
    if (/from\s+["']jose["']/.test(source)) {
      violations.push(rel);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `The auth boundary must not import jose: JWT verification lives in ` +
      `src/lib/oidc/resource-server.ts alone. See docs/adr-resource-server.md.\n` +
      violations.join("\n"),
  );
});

test("every allowed direct jose importer is on the allow-list", () => {
  // Guards the allow-list itself: a new module signing or verifying JWTs must
  // be a deliberate decision recorded here, not a silent drift.
  const srcDir = join(REPO_ROOT, "src", "lib");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    // withFileTypes reads the entry's type from the directory listing itself,
    // so there is no stat/read window for the entry to change in between
    // (CodeQL js/file-system-race, CWE-367).
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      const rel = full.slice(REPO_ROOT.length + 1);
      if (ALLOWED_JOSE_IMPORTERS.has(rel)) continue;
      const source = readFileSync(full, "utf-8");
      if (/from\s+["']jose["']/.test(source)) {
        offenders.push(rel);
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(
    offenders,
    [],
    `A module outside the allow-list imports jose. If it mints or verifies ` +
      `tokens, add it to ALLOWED_JOSE_IMPORTERS in this file with a reason; ` +
      `otherwise route it through src/lib/oidc/resource-server.ts. ` +
      `See docs/adr-resource-server.md.\n${offenders.join("\n")}`,
  );
});