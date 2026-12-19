# ADR: the Builder and payments APIs are one OAuth 2.0 resource server

Status: accepted by John on 2026-12-15 (both phases; strict `typ: at+jwt` on every JWT presented to
the Builder, billing and end-user surfaces). Phase 1 shipped in this change; phase 2's audience
identifier defaults to the issuer until an operator sets `BUILDER_API_RESOURCE` to a distinct URL.

## Decision log

- 2026-12-15 — Phase 1 accepted and implemented: one verifier
  (`src/lib/oidc/resource-server.ts`), every bearer route delegating to it, the structural test
  `src/test/resource-server-structure.test.ts`, RFC 6750 challenges on 401s, and 503 (never 401)
  when the key source is unreachable. No accepted token shape changed.
- 2026-12-15 — Phase 2 accepted with a migration window: issuer-audience tokens stay accepted on
  these surfaces until the operator flips `RESOURCE_SERVER_ALLOW_ISSUER_AUD=0` at the agreed
  cutoff; from then only a token minted for `BUILDER_API_RESOURCE` (RFC 8707 `resource`) passes.
  Tokens issued before the cutoff stop working at their `exp` at the latest. Minting side:
  `getResourceServerInfo` accepts the new indicator; discovery advertises
  `resource_indicators_supported`.
- 2026-12-19 — Review fixes (PR 707):
  - **503 for any store failure.** "Unavailable" now covers every store the verifier reads: the
    signing keys (any loader failure, not only jose's `JWKSInvalid`), the `pmth_` session store,
    the opaque-token store and the app API-key store. The users, keys, admin, on-ramp and
    end-user usage guards answer 503 for it through one mapping,
    `bearerCredentialFailure` in `src/lib/api-guards.ts`.
  - **One audience policy for opaque tokens too.** The stored token's `aud` is checked like a
    JWT's, and a sender-constrained opaque token is refused. This provider mints resource-bound
    tokens only as JWTs, so after the cutoff with a distinct `BUILDER_API_RESOURCE`, opaque
    access tokens are refused on these surfaces. Integrators must request a resource-bound JWT.
  - **End-user identity from the verified token.** End-user routes resolve the user from the
    payload the resource server verified. They no longer re-verify with the token-exchange
    grant's issuer-only audience, which refused resource-audience tokens.
  - **Discovery from the issuer.** The provider's own
    `{issuer}/.well-known/openid-configuration` publishes `resources_supported` and
    `builder_api_resource`, the same fields as the origin-root document.

## Context

PymtHouse is both the authorization server (OIDC issuer) and a resource server: the Builder API
(`/api/v1/apps/{clientId}/…`, `/api/v1/builder/…`), the end-user usage API (`/api/v1/user/…`) and the
billing surfaces accept bearer credentials on money-adjacent routes. The worker side of the same
system already behaves as a strict resource server: pymthouse mints RFC 9068-shaped router tokens
(`src/lib/oidc/mint-router-token.ts` — `typ: at+jwt`, `jti`, `client_id`, ≤1h, RFC 8707 `resource`
for the worker's audience) and builder-core's `JwtBearerAuthenticator`
(`livepeer_builder/adapters/jwt.py`) verifies them like an OAuth resource server must: signature via
cached JWKS, `iss`/`aud`/`exp`/`nbf`, the `at+jwt` type, algorithm/key binding, a lifetime cap,
fail-closed on sender-constrained (`cnf`) tokens, and 503 (never 401) when the key source is
unreachable.

The pymthouse side does not meet that bar. Bearer verification for Builder/end-user routes goes
through `verifyAccessToken` (`src/lib/oidc/access-token-verify.ts`) called ad hoc per route
(`authenticateRequestAsync` in `src/lib/auth.ts`, plus per-route hand-wiring in the users, keys,
billing, plans, identities, openmeter and discovery-profile routes). Gaps, compared with
builder-core's surface:

1. **No `typ` check.** `jose.jwtVerify` accepts any JWT with the right `iss`/`aud` — including an
   **ID token** from the authorization-code flow — as an API credential. The signer mints
   `at+jwt` (`ACCESS_TOKEN_JWT_TYP`); the verifier never requires it.
2. **Audience is the issuer itself.** A token minted for any consumer (device flow, signer session,
   portal SSO) verifies against the Builder and billing surfaces: every credential is replayable
   everywhere. Router tokens correctly carry a worker audience via RFC 8707 `resource`, but
   ordinary access tokens do not have resource audiences at all.
3. **No required-claim checks** (`jti`, `client_id`/`azp`), **no max-lifetime cap**, **no `cnf`
   refusal** — all of which builder-core enforces.
4. **Auth is per-route, not one layer.** Basic-auth-only routes (`authenticateAppClient`) and
   bearer-capable routes are hand-wired individually; a new route can (and historically did) ship
   with a different credential policy. Bearer machine tokens are documented for the whole Builder
   surface but only some routes accept them.
5. **Discovery does not advertise resource-server behavior**: no `resource_indicators_supported`,
   no per-resource audiences, so integrators cannot discover a contract.
6. **Error semantics are ad hoc**: bare 401/403 JSON, no RFC 6750 `WWW-Authenticate` challenges, no
   distinction between "bad credential" (401) and "identity provider unreachable" (503).

## Decision

Make the Builder, end-user and billing surfaces one OAuth 2.0 resource server, verified in one
module, with the worker-side loop as the conformance model. Two phases, so the hardening lands
without breaking integrators before the audience migration is agreed.

### Phase 1 — one verifier, hardened (no token-shape changes)

- One resource-server module (`src/lib/oidc/resource-server.ts`, or extend
  `access-token-verify.ts`) that every authenticated route calls, in place of per-route
  `verifyAccessToken` / `authenticateRequestAsync` calls:
  - require `typ: at+jwt` for JWTs presented to Builder/end-user/billing surfaces;
  - pin algorithms (RS256 only; never `oct`), require `exp`/`iat`/`iss`/`aud`, refuse `cnf`;
  - cap token lifetime;
  - keep the opaque node-oidc-provider access-token path (`oidc_payloads`) and the bare `pmth_*`
    API-key path as first-class credential kinds, each with its own expiry/revocation check;
  - distinct outcomes: invalid credential → 401 with `WWW-Authenticate: Bearer`; key source or DB
    unavailable → 503, never 401.
- Every authenticated route under `/api/v1/apps/`, `/api/v1/builder/`, `/api/v1/user/`, and the
  billing routes goes through it. `withAdminGuard` and `authenticateAppClient` are rebuilt on the
  same module, not replaced by a second one.
- **Structural test** (`src/test/resource-server-structure.test.ts`, run by `npm test`): no route
  under the surfaces above imports `jose`, `verifyAccessToken` or `authenticateRequestAsync`
  directly; the credential policy of each route is declared once. Failure message says how to fix.
- Unit tests mirror builder-core's JWT suite: wrong `typ`, expired, wrong audience, `cnf`, long
  lifetime, unknown `kid`, opaque token, revoked `pmth_` key.

### Phase 2 — audience separation (needs sign-off; money moves)

- A resource identifier for the Builder/payments API (e.g. `https://pymthouse.com/api/v1` or a
  dedicated `urn:pymthouse:resource:builder`); tokens presented to these surfaces must carry it as
  `aud`. The token endpoint already accepts RFC 8707 `resource` for router tokens — generalize it:
  `client_credentials`, device-token exchange and API-key exchanges mint resource-audience tokens
  for the Builder API on request; authorization-code/device access tokens keep the issuer audience
  for portal use and are **refused** on Builder/billing surfaces.
- Advertise `resource_indicators_supported: true` and the identifier in
  `{issuer}/.well-known/openid-configuration`; document per-surface audiences in
  `docs/builder-api.md`.
- Migration: tokens issued before the switch stop working on these surfaces at their `exp`
  (≤ current TTLs). Acceptable for M2M (minutes-to-an-hour, re-mintable) and the SDK device flow
  (re-authenticates); the portal SSO path never used these surfaces. Confirm no long-lived
  `pmth_*` or stored access tokens are persisted by integrators against Builder routes — the
  composite `app_…` presented keys already avoid JWTs.
- The worker loop is unchanged: router tokens already carry the worker audience.

## Consequences

- Integrators must present access tokens minted for the Builder resource once phase 2 ships
  (phase 1 changes nothing about accepted tokens, only what gets rejected: ID tokens, which should
  never have been presented).
- One credential path means one audit surface: `docs/SECURITY.md` can describe resource-server
  conformance in one paragraph instead of per route.
- pymthouse keeps its local-JWKS shortcut (it is both AS and RS); the win is hardening and
  centralization, not network fetches like builder-core's JWKS cache. Builder-core's verifier
  remains the reference for what "conformant" means and for the cross-system tests.
- Rejected: requiring DPoP/mTLS now (no sender-constrained tokens are issued); accepting ID tokens
  with a `typ: jwt` opt-out (builder-core has it; pymthouse's AS should simply not mint tokens that
  need an opt-out).