# Builder API (confidential clients)

Public docs: [docs.pymthouse.com](https://docs.pymthouse.com). Mintlify sources: [pymthouse-docs](https://github.com/eliteprox/pymthouse-docs) (`integration/user-management`, `integration/user-tokens`, Usage API); **Billing API** narrative lives in [pymtdocs](https://github.com/eliteprox/pymtdocs) under `docs/integration/` (`billing.mdx`, `plans.mdx`).

For first-run **Explorer vs Builder** onboarding (dashboard wizard + curl), see [Onboarding](onboarding.md).

This document defines the official PymtHouse Builder API for confidential OAuth clients. It covers machine authentication, end-user provisioning, and issuance of user-scoped JWTs to your backend.

The API follows OAuth 2.0 and OIDC conventions:
- OAuth 2.0 (RFC 6749) for token acquisition
- Bearer token usage (RFC 6750)
- JWT access tokens (RFC 9068)
- Token exchange for remote signer session flow (RFC 8693)
- Resource indicators (RFC 8707)

For issuer-level OIDC behavior and token endpoint details, see [NaaP OIDC integration](naap-oidc-integration.md).

## Identity model

- `client_id` is the canonical app identifier in Builder API URLs.
- **API surfaces:**
  - **Builder (M2M):** canonical `/api/v1/builder/…` for usage; integrator `/api/v1/apps/{clientId}/…` for users, tokens, billing reads (legacy `/apps/…/usage*` aliases remain M2M-only)
  - **End-user:** `/api/v1/user/usage*` (app from Bearer) or `/api/v1/apps/{clientId}/me/…` (path `{clientId}` must match) — bare `pmth_*` key or end-user/signer JWT
  - **Internal:** PymtHouse dashboard/session under canonical `/api/v1/internal/…` (unpublished from the public Scalar UI)
- OIDC issuer stays at `/api/v1/oidc/*`. Public catalog/health stay under `/api/v1/*` without a product prefix.
- Internal database IDs are implementation details and are not part of the public API contract.

## OpenAPI

Machine-readable contract and interactive reference:

| Surface | Spec | Docs UI |
| --- | --- | --- |
| **Public (Builder + End-user)** | `GET /api/v1/openapi.json` | `GET /api/v1/docs` |
| **Internal (dashboard/session)** | `GET /api/v1/internal/openapi.json` | `GET /api/v1/internal/docs` |

The public document includes M2M integrator routes and end-user `/api/v1/user/usage*` plus `/api/v1/apps/{clientId}/me/usage*`. Internal is available at the paths above but is not linked from `/api/v1/docs`.

Regenerate the route inventory after adding handlers: `npm run openapi:generate`. CI runs `npm run check:openapi` to fail on metadata drift.

OIDC issuer metadata remains at `{issuer}/.well-known/openid-configuration`. Signer session exchange accepts a bare `pmth_*` API key as RFC 8693 `subject_token` on both `POST /api/v1/oidc/token` (app resolved from the credential) and `POST /api/v1/apps/{clientId}/oidc/token` (path-scoped). Canonical `subject_token_type` for API keys is `urn:pymthouse:oauth:token-type:api_key` (legacy `urn:ietf:params:oauth:token-type:access_token` still accepted when the subject is key-shaped).

### Breaking changes (API cleanup)

The following deprecated routes were **removed**. Use the canonical replacement:

| Removed | Replacement |
| --- | --- |
| `GET /api/v1/auth/validate` | `POST /api/v1/auth/validate` with `{ "key": "pmth_…" }` (`BPP_VALIDATE_V2=1`) |
| `GET` / `POST` / `DELETE /api/v1/subscriptions` | `POST /api/v1/apps/{clientId}/users`, `GET …/users/{externalUserId}/subscription`, `POST …/allowances` |
| `POST /api/v1/apps/{clientId}/usage/signed-tickets` | Kafka `create_signed_ticket` → OpenMeter collector (no HTTP ingest) |
| `GET` / `POST` / `DELETE /api/v1/apps/{clientId}/keys` | Per-user keys: `…/users/{externalUserId}/keys` |
| `…/users/{externalUserId}/credits` | `…/users/{externalUserId}/allowances` |
| Dashboard BFF `POST /api/pymthouse/keys/exchange` (not served by pymthouse) | `POST /api/v1/apps/{clientId}/oidc/token` |
| `POST /api/v1/apps/{clientId}/auth/api-key/signer-session` | `POST /api/v1/apps/{clientId}/oidc/token` (form `subject_token=pmth_*`) |
| `POST /api/v1/apps/{clientId}/auth/api-key/token` | `POST /api/v1/apps/{clientId}/oidc/token` or M2M `…/users/{externalUserId}/token` |

M2M secret rotation remains at `POST /api/v1/apps/{clientId}/credentials` (provider session).

## Credential types (do not mix)

| Prefix | Role | RFC usage |
| --- | --- | --- |
| Stored API key (`pmth_<hex>`) | Per-app-user **API key** (hashed at rest) | Personal mint returns bare `pmth_*`; Builder mint returns composite presentation of the same secret |
| `app_<24hex>_<secret>` | **Presented** Builder API key (issuance + remote-signer Bearer) | Same secret as the stored key; `app_*` segment routes path-scoped exchange without a DB lookup |
| Client secret (`*_cs_*`) | Confidential client secret | HTTP Basic / `client_secret_post` with the matching client id (RFC 6749 §2.3.1) — never the API-key bearer exchange |
| `app_…` | Public interactive client | Path params and token endpoint `client_id`; `token_endpoint_auth_method=none` (device / SDK; **no** authorization-code redirects) |
| `m2m_…` | Confidential M2M sibling | `client_credentials` only — Builder API / machine tokens |
| `web_…` | Confidential web RP sibling | `authorization_code` + secret + redirects — portal SSO (e.g. Kong Dev Portal); **not** `client_credentials` |

### Bearer JWT rules on these surfaces

Every JWT presented as a Bearer credential to the Builder, billing and end-user
surfaces is verified by one resource server
([`src/lib/oidc/resource-server.ts`](../src/lib/oidc/resource-server.ts),
[ADR](adr-resource-server.md)):

- Only RFC 9068 access tokens pass: `typ: at+jwt` is required. An ID token
  (`typ: JWT`) or any other token type is rejected with 401, even when its
  `iss`/`aud` would otherwise match.
- RS256 only, verified against this issuer's published JWKS; `iss` and `aud`
  are checked, and `exp`, `iat` and `jti` are required claims.
- A sender-constrained token (`cnf`) is refused; a token whose lifetime exceeds
  `RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S` (default 3600s) is refused.
- A 401 carries `WWW-Authenticate: Bearer` (RFC 6750 §3.1). When the key
  source cannot be read the answer is 503, never 401.

During the audience migration window an issuer-audience token is accepted on
these surfaces; after the cutoff only a token minted for the Builder/payments
resource (`BUILDER_API_RESOURCE`, RFC 8707 `resource`) is. See the ADR's
decision log.

Headless **agent network registration** (`GET/POST /api/v1/network/register*`) mints the same presented `app_<24hex>_<secret>` on the platform default app via Ed25519 challenge — it is **not** an M2M client and **not** a platform developer / Turnkey `users` account. See [Onboarding → Agent network registration](onboarding.md#agent-network-registration-headless).

### Client shapes (siblings under one developer app)

| Shape | Client | Secret | Typical grants |
| --- | --- | --- | --- |
| Public interactive | `app_…`, auth method `none` | No | refresh, device (no redirect URIs) |
| M2M backend helper | `m2m_…` | Yes | `client_credentials` |
| Confidential web RP | `web_…` | Yes | auth code + refresh |

Authorization-code (browser / portal) login is registered **only** on the confidential `web_` sibling. The public `app_` client stays secretless for device flow, SDK `client_id`, and API-key routing.

Enable **Confidential web RP** on App profile (same pattern as Confidential M2M backend). Rotate the `web_` secret with `POST /api/v1/apps/{clientId}/credentials?target=web`. Do not put portal SSO credentials on the public SDK client or the M2M helper.

Newly issued **personal** keys are returned as bare `pmth_<hex>`. Builder-minted app-user keys are returned as composite `app_<24hex>_<secret>` (same stored secret):

- Self-serve usage (credential-scoped app): `GET /api/v1/user/usage*` with bare Bearer
- Self-serve usage (path-scoped app): `GET /api/v1/apps/{clientId}/me/usage*` with bare or composite Bearer
- Signer session exchange (RFC 8693): `POST /api/v1/oidc/token` or `POST /api/v1/apps/{clientId}/oidc/token` with `subject_token` = bare `pmth_…` or composite and `subject_token_type=urn:pymthouse:oauth:token-type:api_key`

Composite remains the default presentation for Builder keys so pathless callers can recover the public client id from a single Bearer without a DB lookup. Personal network keys stay bare `pmth_*`; the remote-signer identity webhook exchanges that Bearer on the issuer path (`POST /api/v1/oidc/token`) by resolving the stored key. Personal `sdkToken` embeds the same bare Authorization header.

**Design notes**

- Personal keys stay bare for usage/self-serve, as `Authorization: Bearer` on the remote signer, and inside personal `sdkToken` (`--token`). The webhook treats `pmth_*` as an API key (not a JWT) and resolves the app from the credential.
- Builder app-user mint returns composite as the presented `apiKey` (and in `sdkToken`) so pathless callers can recover `{clientId}` without a lookup.
- Tenancy also lives in the URL for Builder and end-user self-serve routes; the bare secret segment alone is enough there.
- `formatCompositeApiKey` / `splitCompositeApiKey` parse the composite presentation form.

Do not pass M2M client secrets as `subject_token` on the signer session exchange route — use M2M HTTP Basic instead.

### Implementation tasks

- [x] Issue bare `pmth_*` from personal key mint; composite `app_*_*` from Builder app-user key mint.
- [x] Publish `@pymthouse/clearinghouse-identity-webhook` with the matching composite parser (`0.4.2`).
- [x] End-user usage at `/api/v1/user/usage*` (app from credential) and `/api/v1/apps/{clientId}/me/usage*` (path-scoped).
- [x] Remote-signer webhook exchanges bare personal `pmth_*` Bearers via issuer-path RFC 8693 (app from the stored key).

## Authentication

### 1) Obtain machine token (client credentials grant)

Call the OIDC token endpoint:

```http
POST /api/v1/oidc/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&
client_id=<client_id>&
client_secret=<client_secret>&
scope=users:read users:write users:token
```

Or equivalently: `POST {issuer}/token` with the same body (issuer includes `/api/v1/oidc`).

### 2) Calling Builder and Usage routes

**Most Builder integrator routes** (users, tokens, billing reads, discovery) accept either:

```http
Authorization: Bearer <access_token>
```

or confidential **HTTP Basic** auth:

```http
Authorization: Basic base64(client_id:client_secret)
```

**Usage API (Builder + legacy aliases):** confidential-client **HTTP Basic is required** for `/api/v1/builder/apps/…/usage*` and legacy `/api/v1/apps/…/usage*`. Bearer access tokens are not accepted on those paths. Dashboard session usage uses Internal routes (`/api/v1/internal/dashboard/usage`, `/api/v1/internal/me/usage/requests`). No extra OAuth scope is required beyond valid credentials for that app.

---

## User management

**Base path:** `/api/v1/apps/{clientId}/users`

| Method | Path | Required scope | Description |
| --- | --- | --- | --- |
| `GET` | `/api/v1/apps/{clientId}/users` | `users:read` | List provisioned users (all statuses) |
| `POST` | `/api/v1/apps/{clientId}/users` | `users:write` | Create/upsert user (`externalUserId` required; optional `email`, `status`) |
| `PUT` | `/api/v1/apps/{clientId}/users` | `users:write` | Update user `email` and/or `status` |
| `DELETE` | `/api/v1/apps/{clientId}/users?externalUserId=...` | `users:write` | Soft-deactivate user (`status: inactive`) — frees an end-user cap slot |

**Status contract:** `status` is `active` or `inactive` only. New users default to `active`. `DELETE` sets `inactive`. Reactivate with `PUT`/`POST` `{ "status": "active" }` (consumes a free cap slot when the activation gate is enforced). Inactive identities cannot mint tokens or resolve API keys; they remain listed for audit and billing history.

**Dashboard:** App → Identities shows every M2M identity and supports deactivate / reactivate for owners and app admins. Payments → Activation shows `active / cap` and links to Identities when the cap is reached. Raising the numeric cap is admin-only (see #401); developers reclaim capacity by deactivating unused identities.

---

## Signer session exchange (RFC 8693)

Exchange a user access JWT **or** a per-app-user API key (`pmth_*`) for a short-lived signer JWT (`SignerSession`).

| Endpoint | App resolution |
| --- | --- |
| `POST /api/v1/oidc/token` | From the `subject_token` credential (bare `pmth_*` or composite) |
| `POST /api/v1/apps/{clientId}/oidc/token` | Path `{clientId}` must match the credential |

`Content-Type: application/x-www-form-urlencoded`.

| Field | Value |
| --- | --- |
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | User access JWT **or** per-app-user API key (`pmth_*` / composite) |
| `subject_token_type` | API key: `urn:pymthouse:oauth:token-type:api_key` (canonical). JWT: `urn:ietf:params:oauth:token-type:access_token`. Legacy: `access_token` is still accepted for key-shaped subjects. |
| `audience` / `resource` | Optional; when provided must match configured signer audience (issuer URL, `SIGNER_TOKEN_AUDIENCE`, or legacy `livepeer-clearinghouse` / `livepeer-remote-signer`) |
| `discovery_url` | Optional override for network discovery (defaults to `{signer_url}/discover-orchestrators`) |
| `caps` | Optional; repeatable capability filters for remote-signer discovery (`caps=pipeline/model`) |

Optional HTTP Basic with the M2M client (`m2m_*` + secret). When omitted, the `subject_token` alone authenticates the exchange. Do not use client secrets (`pmth_cs_*`) as `subject_token`.

Returns the canonical **`SignerSession`** envelope: `access_token`, `token_type`, `expires_in`, `scope`, optional `signer_url`, optional `discovery_url` (defaults to `{signer_url}/discover-orchestrators`; not OIDC metadata), optional `caps` (remote-signer capability filters), optional `issued_token_type`, optional `correlation_id`, and optional PymtHouse extensions `balanceUsdMicros` / `lifetimeGrantedUsdMicros`.

Example (bare API key on the issuer token endpoint — personal key, no `{clientId}` in the URL):

```bash
curl -sS \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "subject_token=pmth_..." \
  --data-urlencode "subject_token_type=urn:pymthouse:oauth:token-type:api_key" \
  "https://your-pymthouse.example/api/v1/oidc/token"
```

Example (API key on the app-scoped route):

```bash
curl -sS \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "subject_token=pmth_..." \
  --data-urlencode "subject_token_type=urn:pymthouse:oauth:token-type:api_key" \
  "https://your-pymthouse.example/api/v1/apps/app_…/oidc/token"
```

Example (user JWT after device flow or M2M user-token mint):

```bash
curl -sS \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "subject_token=USER_JWT" \
  --data-urlencode "subject_token_type=urn:ietf:params:oauth:token-type:access_token" \
  "https://your-pymthouse.example/api/v1/apps/app_…/oidc/token"
```

---

## Issue user-scoped JWT

`POST /api/v1/apps/{clientId}/users/{externalUserId}/token`

- Requires **`users:token`** on the calling client.
- Optional JSON body:

```json
{ "scope": "sign:job" }
```

- Requested scope must be a subset of the **public app client’s** allowed scopes (see product-specific validation in code).
- `admin` is explicitly rejected.
- Default scope when omitted: `sign:job`.
- Lifetimes are **not** the interactive OIDC TTLs: access is 15 minutes, refresh is 30 days. `OIDC_ACCESS_TOKEN_TTL_SECONDS` / `OIDC_REFRESH_TOKEN_TTL_SECONDS` do not apply here.

---

## OIDC access and refresh TTLs

Interactive OIDC tokens (authorization code, device flow, DCR — e.g. Claude Desktop after MCP connect) use node-oidc-provider TTLs:

| Token | Env | Default |
| --- | --- | --- |
| Access JWT | `OIDC_ACCESS_TOKEN_TTL_SECONDS` | `3600` (1 hour) |
| Refresh (rotated on use) | `OIDC_REFRESH_TOKEN_TTL_SECONDS` | `7776000` (90 days) |
| Grant / Session | follow refresh | same as refresh |

Keep access at 1 hour unless you have a reason to shorten it. Lengthening access only grows the stolen-token window; clients should refresh. Grant and Session must stay at least as long as refresh or a rotated refresh dies when the grant expires. The Session TTL does not keep anyone signed in by itself: see [Signing out](#signing-out).

Signer session JWTs from RFC 8693 exchange stay **5 minutes** and are not env-driven.

---

## Complete device authorization (RFC 8628 + RFC 8693)

Device login uses the **OIDC token endpoint** `POST {issuer}/token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` — not a separate Builder URL.

### Verification URLs

For device code clients, `/device/auth` responses use:

- **`verification_uri`** — Short URL: `{public origin}/oidc/device`
- **`verification_uri_complete`** — Prefer this for browser open. When third-party device login is enabled, it points **directly** at your registered **`initiate_login_uri`** with OIDC Core third-party login params (`iss`, `target_link_uri`, optional `login_hint`). `target_link_uri` embeds `user_code`, `client_id`, and `iss` and must stay on the OP origin at path `/oidc/device`. When third-party login is off (or the initiate URI is invalid), complete is the device page with those query params.

Unauthenticated users who open the plain **`verification_uri`** (or typed device page) may still be redirected once through `/oidc/device/initiate-login` when the app opts in (that hop sets a short-lived skip cookie for pre-approval returns). The redirect target is loaded **from the database for `client_id`** (open-redirect safe). Federated apps should complete approval via RFC 8693 on the RP (not the OP device form with a local PymtHouse session).

**Opt-in:** Enable **Redirect device verification to initiate login URI** and set **Initiate login URI** to your HTTPS endpoint that accepts `iss`, `target_link_uri`, and optional `login_hint`. Validate `iss` against discovery and validate `target_link_uri`. **Option B (NaaP):** after login, mint a user JWT via Builder, then call `POST {issuer}/token` with token exchange and `resource=urn:pmth:device_code:<user_code>` (M2M Basic auth), and show a success screen on the RP instead of sending the browser back to `target_link_uri`. If you do return to `target_link_uri` after approval, `/oidc/device` detects the bound DeviceCode and shows a terminal "Device approved" page (no re-federation).

Treat `initiate_login_uri` as a sensitive redirect (HTTPS in production; HTTP on localhost in dev). Avoid open redirects; use CSRF protection on forms that start login.

### Server-side completion (RFC 8693)

1. Mint a **user-scoped access token** (JWT) via `POST /api/v1/apps/{publicClientId}/users/{externalUserId}/token` (subject token must be issued to the **public** `app_…` client).
2. Call **`POST {issuer}/token`** with confidential **M2M Basic auth** (`m2m_…` client) and form body:

| Field | Value |
| --- | --- |
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | JWT from step 1 |
| `subject_token_type` | `urn:ietf:params:oauth:token-type:access_token` |
| `resource` | `urn:pmth:device_code:<user_code>` (same code the CLI received; normalization matches `/oidc/device`) |

- M2M client must allow **`device:approve`** or **`users:token`**.
- **`subject_token`** must be a valid access token issued by this issuer to the **public** `app_…` client (`client_id` / `azp`).
- The **public** OIDC client must have **Redirect device verification to initiate login URI** enabled (`device_third_party_initiate_login`) where required.
- On success, the pending RFC 8628 device grant is bound; the response follows RFC 8693 (`access_token`, `issued_token_type`, etc.).

**End-to-end device login** (high level):

```mermaid
sequenceDiagram
  autonumber
  participant Dev as CLI or device
  participant Tok as Issuer POST /token
  participant Br as Browser
  participant IdP as Your login / session
  participant Bld as Builder API
  participant M2M as Your backend M2M

  Dev->>Tok: Device authorization (RFC 8628)<br/>public app client_id
  Tok-->>Dev: device_code, user_code, verification URIs
  Br->>Tok: User opens verification UI
  Note over Br,IdP: Optional third-party initiate_login to your IdP
  IdP->>M2M: User authenticated
  M2M->>Bld: Mint user JWT for end user<br/>Basic m2m credentials
  Bld-->>M2M: Access JWT (audience = public app_)
  M2M->>Tok: Token exchange RFC 8693<br/>resource = urn:pmth:device_code:...<br/>Basic m2m credentials
  Note right of Tok: Binds pending device grant
  Tok-->>M2M: 200 RFC 8693 response
  Dev->>Tok: Poll with device_code
  Tok-->>Dev: End-user tokens for device session
```

**Token-exchange step only** (what most server integrations implement after minting `USER_JWT`):

```mermaid
sequenceDiagram
  autonumber
  participant M2M as M2M client
  participant Tok as Issuer POST /token

  M2M->>Tok: grant_type=token-exchange
  Note right of M2M: Authorization Basic<br/>client_id:client_secret = m2m_:secret
  Note right of M2M: subject_token = user JWT from Builder<br/>subject_token_type = access_token<br/>resource = urn:pmth:device_code:USERCODE
  Tok-->>M2M: access_token, issued_token_type, ...<br/>device grant bound as side effect
```

Example (after minting `USER_JWT` via Builder):

```bash
ISSUER="https://your-pymthouse.example/api/v1/oidc"
M2M_ID="m2m_..."
M2M_SECRET="pmth_cs_..."
USER_JWT="eyJ..."   # access_token from Builder user-token step (sign:job)

curl -sS -u "${M2M_ID}:${M2M_SECRET}" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "subject_token=${USER_JWT}" \
  --data-urlencode "subject_token_type=urn:ietf:params:oauth:token-type:access_token" \
  --data-urlencode "resource=urn:pmth:device_code:ABCD-EFGH" \
  "${ISSUER}/token"
```

**Implied consent:** For confidential clients with third-party device login enabled, when the user opens the verification UI with a **prefilled** `user_code` from `verification_uri_complete`, the secondary “Authorize” step may be skipped after a successful lookup (the user still authenticated at your site or the OP).

---

## Remote signer session exchange (RFC 8693)

Exchange a short-lived access token for a long-lived opaque remote signer session token (`pmth_*`):

```http
POST {issuer}/token
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
subject_token_type=urn:ietf:params:oauth:token-type:access_token
subject_token=<access_token>
scope=sign:job
```

**Constraints:**

- The authenticated `client_id` must match the `subject_token` audience / client binding (`client_id` or `azp`).
- The `subject_token` must already include `sign:job` scope.

```mermaid
sequenceDiagram
  autonumber
  participant Cli as OAuth client
  participant Tok as Issuer POST /token

  Cli->>Tok: grant_type=token-exchange<br/>subject_token = short-lived access JWT
  Note right of Cli: Same client_id/azp as subject JWT
  Tok-->>Cli: Remote signer session token pmth_*
```

---

## Interactive login and machine access

### Authorization code (interactive / portal SSO)

Use the confidential **`web_…`** sibling (not the public `app_…` client):

1. Redirect the user to `{issuer}/auth` with `response_type=code`, `client_id` (`web_…`), `redirect_uri`, `scope`, `state`.
2. Exchange the code at `{issuer}/token` with `grant_type=authorization_code`, the same `redirect_uri`, and `client_id` + `client_secret`.
3. Request only scopes allowed for that client. Confidential clients must authenticate at the token endpoint.

Public `app_…` clients do not register redirect URIs and do not advertise `authorization_code` — use device flow (RFC 8628) or API keys for interactive / end-user access on the public client.

### Signing out

A browser that signed in to your app through PymtHouse holds two sign-ins: your app's session and the PymtHouse one. Clearing only your own leaves the person signed in to PymtHouse, so the next sign-in lets them straight back in. To sign them out fully, clear your session, then send the browser to PymtHouse (OpenID Connect RP-Initiated Logout):

```http
GET {issuer}/session/end
  ?client_id=web_...
  &post_logout_redirect_uri=https://app.example.com/signed-out
  &state=...
```

- Read the address from `end_session_endpoint` in the discovery document. It takes no client secret, so a link or redirect from the browser is enough.
- Register each `post_logout_redirect_uri` exactly, under **Post-logout redirects** in App settings (shown once the confidential `web_…` client is enabled). It may be on a different origin from your redirect URIs. An unregistered one is refused.
- PymtHouse asks the person to confirm, then returns them with your `state`.

| The person | What ends |
| --- | --- |
| Confirms signing out | The PymtHouse sign-in in that browser, for the dashboard and every app, and refresh tokens issued without `offline_access` |
| Chooses to stay signed in | Your app's authorization only |
| Signs out of the PymtHouse dashboard | The next sign-in to any app asks again |

Signing out ends the PymtHouse sign-in only for the person who signed in to your app. If the browser is now signed in to PymtHouse as someone else, or no longer holds a provider session, PymtHouse stays signed in and the next app sign-in uses that person.

PymtHouse does not tell other apps that someone signed out (no back-channel logout). A session your app already opened lasts until your app ends it, so keep it short if that matters.

An app is let in without asking only while the browser is signed in to PymtHouse as the same person. Otherwise `{issuer}/auth` shows the sign-in page, or returns `login_required` for `prompt=none`.

### Client credentials (machine)

```http
POST {issuer}/token
grant_type=client_credentials
client_id=...
client_secret=...
scope=...
```

---

## Clearinghouse signer mint (Option A)

M2M clients with `sign:mint_user_token` (auto-added when public client has `sign:job`):

```http
POST /api/v1/oidc/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&
client_id=<m2m_client_id>&
client_secret=<m2m_client_secret>&
scope=sign:mint_user_token&
external_user_id=<platform-user-id>
```

Response is a **`SignerSession`** envelope (`access_token` is a short-lived signer JWT). Optional PymtHouse extensions: `balanceUsdMicros`, `lifetimeGrantedUsdMicros`.

For RFC 8693 exchange after minting a user JWT, use `POST /api/v1/apps/{clientId}/oidc/token` (not the global OIDC token endpoint).

Direct signing uses `@pymthouse/builder-sdk/signer/server` — mint a user JWT via Builder API OIDC, forward it to the remote signer DMZ, and sign there directly. The PymtHouse `/api/signer/*` signing proxy is **removed**; only `POST /api/signer/device/exchange` remains for device JWT mint. Use `GET /api/v1/apps/{clientId}/signer/routing` for the DMZ URL and webhook URL.

**Identity:** go-livepeer calls `POST /webhooks/remote-signer` (configured via `-remoteSignerWebhookUrl`) to verify the end-user JWT. The webhook returns `auth_id` (`client_id:usage_subject`) for go-livepeer state persistence. Wire `usage_subject` is `payer#actor` when the actor differs from the payer:

- Owner self-usage: `owner:{users.id}` (no `#`)
- `owner_rollup` end-user: `owner:{ownerId}#{externalUserId}` — CloudEvent `subject` = bare `{ownerId}` (payer); `data.external_user_id` = actor
- Merchant end-user: `eu_{end_users.id}#{externalUserId}` — CloudEvent `subject` = `eu_…` (payer); `data.external_user_id` = actor
- Legacy (no `#`): compound `app_…:externalUserId` or bare forms still accepted for one JWT TTL after cutover

JWTs carry `billing_subject_key` (payer) and keep `cost_owner_user_id` for owner_rollup so tokens minted before deploy still meter correctly. App-owner JWTs keep bare `sub` / `external_user_id` = `{users.id}` with `user_type: "app_owner"`.

**Usage metering (signer-authoritative, async collector):**

1. **Authoritative event:** go-livepeer remote signer emits `create_signed_ticket` events to Kafka (`livepeer-gateway-events`) with `computed_fee` and `auth_id` (`client_id:usage_subject`).
2. **Collector ingest:** OpenMeter collector consumes Kafka, parses `auth_id` once (first-colon split), splits the usage_subject remainder on `#` when present (payer#actor), converts Wei to **exact** `network_fee_usd_micros` via `fee_wei * eth_usd / 1e12` (no per-ticket ceil — fractional micros are allowed), and writes normalized CloudEvents to OpenMeter/Konnect:
   - `subject` = **payer** customer key: bare `{users.id}` for owners / owner_rollup, `eu_{end_users.id}` for merchant end-users, or legacy compound `auth_id` when no `#`
   - `data.client_id` = tenant (developer app OAuth `client_id`)
   - `data.external_user_id` = **actor** (integrator external id) for meter groupBy — never overwritten with the payer
   - `data.billing_subject_key` / `data.billing_subject_kind` / `data.actor_end_user_id` / `data.schema_version` = `"2"`
   - `data.usage_subject` = payer wire form after strip
   - `data.auth_id` retained for compatibility
   - `data.openmeter_customer_key` = payer customer key
   - `data.fee_wei` = Wei from Kafka `computed_fee` as a **number** (required for OpenMeter SUM; authoritative network cost input)
   - `data.eth_usd_price` = ETH/USD oracle rate used for that event’s Wei → USD micros conversion
   - `data.manifest_id` = stream / remote-signer session mid; falls back to Kafka `session_id` (payment StateID) then `request_id` when missing (`"unknown"` only as last resort)
   - `data.billable_secs` = billable duration from the signer as a **number** (required for OpenMeter SUM; prefer this over `pixels` for time analytics across LV2V and BYOC signers)
   - `data.app` = signer **model attribution** (for example `livepeer-example/hello-world`). Collector and HTTP ingest dual-write the same resolved value onto `data.model_id` so legacy meters that still `groupBy` `model_id` keep attributing. For `pipeline=live-video-to-video` with an empty app, the collector sets `data.app` (and `data.model_id`) to `live-video-to-video`.
   - `data.pipeline` is passed through as-is (not split on `:`)

**Rounding policy:** Exact fractional micros at ingest. Balance gate, Usage API totals, and session (`groupBy=manifest`) fees **ceil once** at the read/session boundary so dense sub-micro ticket streams accumulate into whole micros without overbilling. Invoice line totals round **up to the next cent**.

**Prepaid credits:** App owners share one Konnect customer (bare `{users.id}`) across all owned apps. End-users use stable `eu_{end_users.id}` customers (eagerly ensured at provision; Starter only when that customer is the payer — i.e. merchant mode). New owners start on **Owner Sandbox Starter** (`pymthouse_owner_starter`) on the free/sandbox billing profile — included usage via rate-card `discounts.usage`, **hard balance gate** (mint/signer returns `trial_credits_exhausted` at spendable=0; no overage invoice). **Owner Paid tiers** (`pymthouse_owner_paid` / `pymthouse_owner_paid_*`) are admin-managed in `owner_subscription_tiers`: flat monthly fee + included usage + overage. Flow: Add payment method (`POST /api/v1/me/billing/payment-method`) — card attach alone does **not** subscribe; setup success promotes the card to the Stripe/Konnect **default** PM when missing — then explicit Upgrade (`POST /api/v1/me/billing/upgrade-paid` with `{ planKey, confirm: true }`): pins the owners Stripe profile, changes the subscription (new billing cycle), invoices the flat fee, and enables overage `charge_automatically`. Mid-cycle gathering invoices are raised opportunistically on SignerSession mint/reauth once unbilled debt enters the lead window, and swept daily by the OpenMeter billing profile's collection alignment (see [Billing state](#billing-state)). Under `owner_rollup`, M2M end-user usage rolls up to that **owner** wallet (payer) while analytics filter by actor `external_user_id`. Money reads (spendable, debt, invoices, payment methods) key off the payer; usage reads key off actor + `client_id`. Legacy compound `app_…:externalUserId` customers dual-read until `scripts/openmeter-migrate-end-user-customers.ts` completes. Dashboard owner prepaid strip reads the shared owner wallet.

Retail pricing comes from **OpenMeter plans/rate cards** synced when plans are published (`POST`/`PUT …/plans`), not from bps markup on network cost at sign time.

---

## Usage API

Aggregated request and fee usage for a developer application — read-only, tenant-scoped, for billing dashboards and analytics. It follows the same **`client_id`** path convention as the Builder API.

Totals and `groupBy=user` / `groupBy=pipeline_model` read from billing meters (`network_fee_usd_micros`, `signed_ticket_count`). `groupBy=pipeline_model` labels come from signer `data.app` (with `live-video-to-video` pipeline as the app name when app is empty). `groupBy=manifest` reads analytics meters (`network_fee_usd_micros_by_manifest`, `fee_wei`, `billable_secs`) and returns `byManifest` rows with `manifestId`, `networkFeeUsdMicros` (rounded up once per session/read boundary), `networkFeeUsdExact`, `feeWei`, and `billableSecs`. The `network_fee_usd_micros` meter SUMs fees per `(client_id, external_user_id)` where `external_user_id` equals collector-emitted `usage_subject`. **`OPENMETER_URL` is required** — responses include `"source": "openmeter"`. Allowance balance is never read from Postgres.

Every usage answer has `source`, which says which meters it was read from:

| `source` | App's balance authority | Read from |
| --- | --- | --- |
| `openmeter` | `openmeter` (and any app without one) | The signed-ticket meters above. |
| `job_events` | `m4` | The job-event meters a builder-core work engine writes (`livepeer_job_*`, PymtHouse's hosted OpenMeter). |

For `job_events`:
- `requestCount` is delivered jobs, and `networkFeeUsdMicros` is their wholesale USD, summed exactly and rounded half-up once per row.
- Totals and every row also carry `inputTokens` and `outputTokens` (token-priced jobs; 0 when there were none) and `deliveredMs` (run time of delivered jobs).
- A payer is matched exactly on the `external_user_id` of the token their jobs ran with.
- `groupBy=pipeline_model` groups by the job's app (as `pipeline`) and model. `daily_pipeline` is by UTC day.
- `groupBy=manifest` is `400 unsupported_for_job_usage`: jobs have no manifest.
- The identities page reads the same meters: request count, spend, run time (as billable seconds) and the last day a job was delivered.

### End-user Usage API

End users can read **their own** usage with the credential they already hold (no M2M Basic):

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/user/usage` | Aggregates for the authenticated subject; app resolved from the Bearer credential |
| `GET /api/v1/user/usage/balance` | Plan included-usage allowance for that subject |
| `GET /api/v1/user/usage/requests` | Signed-ticket history (`groupBy=session\|request`, `manifestId`, `gatewayRequestId`, `cursor`, `limit`) |
| `GET /api/v1/apps/{clientId}/me/usage` | Same aggregates with path-scoped app (`{clientId}` must match the credential) |
| `GET /api/v1/apps/{clientId}/me/usage/balance` | Same balance, path-scoped |
| `GET /api/v1/apps/{clientId}/me/usage/requests` | Same request history, path-scoped |

**Auth:** `Authorization: Bearer` with a bare `pmth_*` app-user key, a programmatic user JWT, or a signer JWT (`external_user_id` + `client_id`). Optional composite `app_*_*` is still accepted. On `/apps/{clientId}/me/…`, path `{clientId}` must match the credential’s public app. Identity is taken **only** from the token — do **not** pass `externalUserId` (rejected with 400).

```bash
curl -sS -H "Authorization: Bearer ${API_KEY}" \
  "${BASE_URL}/api/v1/user/usage?groupBy=pipeline_model"

curl -sS -H "Authorization: Bearer ${API_KEY}" \
  "${BASE_URL}/api/v1/user/usage/balance"

curl -sS -H "Authorization: Bearer ${API_KEY}" \
  "${BASE_URL}/api/v1/user/usage/requests?limit=25"

# Path-scoped equivalent when the client id is already known:
curl -sS -H "Authorization: Bearer ${API_KEY}" \
  "${BASE_URL}/api/v1/apps/${CLIENT_ID}/me/usage?groupBy=pipeline_model"
```

### Builder Usage API (M2M)

Canonical Builder paths (**M2M Basic only**):

- `GET /api/v1/builder/apps/{clientId}/usage`
- `GET /api/v1/builder/apps/{clientId}/usage/balance?externalUserId=…`

**Deprecated legacy aliases** (same M2M-only auth; prefer `/builder/…`):

- `GET /api/v1/apps/{clientId}/usage`
- `GET /api/v1/apps/{clientId}/usage/balance?externalUserId=…`

Provider-session usage for the dashboard uses Internal routes (`/api/v1/internal/dashboard/usage`, `/api/v1/internal/me/usage/requests`; legacy `/api/v1/dashboard/usage` and `/api/v1/me/usage/requests` still work).

### Session request history (Internal / Usage dashboard)

**Endpoint:** `GET /api/v1/me/usage/requests` (alias: `GET /api/v1/internal/me/usage/requests`)

Session-authenticated (NextAuth). Default UI view is **sessions** (`groupBy=session`); expand a session for per-request detail, or use `groupBy=request` for the flat ticket list.

| Query | Description |
| --- | --- |
| `groupBy` | `session` (default in UI) — one row per `manifest_id` from analytics meters (`network_fee_usd_micros_by_manifest`, `fee_wei`, `billable_secs`) with session fee rounded up once at the read boundary. `request` — flat CloudEvent list, newest first. |
| `manifestId` | When `groupBy=request`, restrict to one session mid (used when expanding a session). |
| `cursor` | Opaque pagination cursor from a prior response |
| `limit` | Page size (default 25, max 50) |
| `clientId` | Optional public OIDC `app_…` id to restrict to one app (used by `/apps/{id}/usage`). Repeatable / comma-separated `clientIds` for multi-app filters. **Required for `groupBy=session`.** |
| `scope` | `own` (default) — apps the viewer owns or administers (every identity on them) plus apps where the viewer only holds an `app_users` membership (their own usage subjects there). `all` — **platform admins only**; platform-wide history for the selected `clientId`(s) (All Usage tab). Non-admins receive `403`. |
| `externalUserId` | Optional identity filter (repeatable, or comma-separated `externalUserIds`). Narrows rows to those `external_user_id` values within whatever the scope already authorizes. |

`scope=own` never trusts the requested `clientId`s on their own: the server intersects them with the viewer's owned/administered apps and memberships, so an unauthorized app returns no rows. The identity filter likewise only narrows — on membership-only apps it is intersected with the viewer's own subjects (`users.id` plus `app_users.external_user_id` rows matching the session email). Responses include `items`, `nextCursor`, `openMeterConfigured`, `scope`, and `groupBy`.

Per-request fees in the UI are valued exactly from `feeWei × ethUsdPrice` (full sub-micro precision). Session fees are rounded up once at the session/read boundary (same policy as Usage API `groupBy=manifest` totals).

### End-user usage (Bearer subject)

Integrators (e.g. Livepeer Dashboard / `@pymthouse/builder-sdk`) mint a user JWT via Builder `POST .../users/{externalUserId}/token`, then call these routes. Subject is forced from the credential — do **not** pass `userId` / `externalUserId` query params (rejected with 400).

**Endpoint:** `GET /api/v1/user/usage` (or `GET /api/v1/apps/{clientId}/me/usage`)

Same OpenMeter usage shape as `GET /api/v1/builder/apps/{clientId}/usage`, always scoped to the Bearer subject. Supports `startDate`, `endDate`, `groupBy` (`none` / `user` / `pipeline_model` / `daily_pipeline` / `manifest`), and `include=retail`.

**Endpoint:** `GET /api/v1/user/usage/balance` (or `GET /api/v1/apps/{clientId}/me/usage/balance`)

Plan included-usage allowance for the Bearer subject (`balanceUsdMicros` / `remainingUsdMicros` = remaining plan discount, `lifetimeGrantedUsdMicros` = included total for the cycle, `consumedUsdMicros` = granted − remaining, `hasAccess` from spendable). Prepaid credits settle invoices/charges and are not the meter source. Builder M2M equivalent: `GET /api/v1/builder/apps/{clientId}/usage/balance?externalUserId=...` (legacy `/api/v1/apps/.../usage/balance` alias is M2M-only too).

Every balance answer has `source`, which says where the money is held:

| `source` | App's balance authority | Figures |
|---|---|---|
| `openmeter` | `openmeter` | As above: plan included usage and prepaid credits. |
| `clearinghouse` | `m4` | The payer's allocation at the clearinghouse. `balanceUsdMicros`, `remainingUsdMicros` and `spendableUsdMicros` are all what is available, floored to micros; it can be negative when a job overshot. `lifetimeGrantedUsdMicros` is what was granted to the allocation and `consumedUsdMicros` what it spent (half-up; `null` when the provider did not report it). `asOf` is when it was read, `allocationStatus` the provider's status (`null` before the payer's first allocation, when every amount is 0). `hasAccess` needs an `active` allocation with money available. |

When the clearinghouse or its payment provider cannot be read, the answer is `503` with `code: "balance_unavailable"` and `Retry-After`: the balance is unknown, never 0.

**Endpoint:** `GET /api/v1/user/usage/requests` (or `GET /api/v1/apps/{clientId}/me/usage/requests`)

Lists signed-ticket CloudEvents for the **token subject only** — newest first. Supports `groupBy=session|request`, `manifestId`, and `gatewayRequestId` (same session/request semantics as `/api/v1/me/usage/requests`).

| Query | Description |
| --- | --- |
| `groupBy` | `session` or `request` (default `request`) |
| `manifestId` | When `groupBy=request`, filter to one session mid |
| `gatewayRequestId` | Repeatable. When `groupBy=request`, return only rows whose `gateway_request_id` matches (max 50) |
| `cursor` | Opaque pagination cursor from a prior response |
| `limit` | Page size (default 25, max 50) |

Responses include `items`, `nextCursor`, `openMeterConfigured`, `groupBy`, plus `clientId` / `externalUserId` echoed from the credential.

**Balance (Builder M2M):** `GET /api/v1/builder/apps/{clientId}/usage/balance?externalUserId=...` (legacy `/api/v1/apps/...` alias) is the confidential-client equivalent when an end-user JWT is not available.

**Starter plan (per app):** Each app has a seeded **Starter** plan (`isStarterDefault`) for M2M end users, separate from **Network Price** (discovery-only, not synced to OpenMeter). End-user Starter syncs to OpenMeter/Konnect with a `network_spend` rate card for settlement (`credit_then_invoice`) and included usage via `discounts.usage` (amount from `plans.included_usd_micros`, seeded by `OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS`, default `$0`). Platform owners can **rename** it and **disable** it (`PUT /api/v1/apps/{clientId}/starter-plan` with `name` and/or `status: "draft"`). While disabled, new end users are not auto-subscribed and cannot change onto it; existing Starter subscribers keep working. **App owners** share one platform wallet on bare `{users.id}`: **Owner Sandbox Starter** (`pymthouse_owner_starter`) first (sandbox profile, hard balance gate; included usage from `platform_billing_settings` / per-owner override, not the app-starter env var), then an **Owner Paid tier** (`pymthouse_owner_paid` / `pymthouse_owner_paid_*`) after payment-method attach and explicit Upgrade (`/api/v1/me/billing/upgrade-paid` with `{ planKey, confirm: true }` — flat fee + included usage + overage). Not a per-app Neon plan row. New end users are auto-subscribed to the app Starter when provisioned (`POST /users`, signer mint, Kafka collector ingest / `openmeter-ensure-customer`) unless that plan’s `status` is `draft`.

**Manual allowance top-ups:** Free prepaid grants are **admin-only** via `POST /api/v1/admin/billing/owners/{userId}/grants` (customer-service / platform admin Bearer or session). Builder `POST /api/v1/apps/{clientId}/users/{externalUserId}/allowances` returns `403 free_grant_admin_only`. Paid balance adds use Stripe Checkout wallet top-up (`source: topup` via webhook).

**Credit balance (Builder M2M):** `GET /api/v1/apps/{clientId}/users/{externalUserId}/allowances` is a thin Konnect `GET /v3/openmeter/customers/{customerID}/credits/balance` read. PymtHouse resolves the OpenMeter customer for that end user, then returns that currency’s `live`, `pending`, and `settled` decimal-dollar strings. Do not merge currencies. Use **live** for operational spend checks (“can they spend more?” — open charges already applied). Use **settled** for audit-style views. **pending** is unbooked / future-dated grants and is not spendable yet.

```bash
curl -sS \
  -u "${M2M_ID}:${M2M_SECRET}" \
  "${BASE_URL}/api/v1/apps/${CLIENT_ID}/users/${EXTERNAL_USER_ID}/allowances"
```

```json
{
  "externalUserId": "eu_43eac8e3fe4dd854633da7a23fb21114",
  "customerId": "01K…",
  "currency": "USD",
  "live": "0.50",
  "pending": "0.50",
  "settled": "0.50",
  "retrievedAt": "2026-08-13T12:00:00.000Z"
}
```

Optional Konnect filters: `filter[currency][eq]=USD` (default USD) and `filter[feature_key][eq]=input_tokens` (unrestricted credits plus credits restricted to that feature). `GET .../usage/balance` remains plan **included** remaining — it is not this credits ledger.

The answer has `source`. For an `m4` app it is `clearinghouse`: `live` and `settled` are both what the payer's allocation has available, in dollars with six places; `pending` and `customerId` are `null`; `availableUsdMicros`, `grantedUsdMicros`, `spentUsdMicros` and `allocationStatus` give the allocation in micros. The Konnect filters do not apply. A clearinghouse that cannot be read is `503 balance_unavailable`.

**Endpoint:** `GET /api/v1/builder/apps/{clientId}/usage` (legacy alias: `GET /api/v1/apps/{clientId}/usage`)

### Identity model

- **`clientId`** in the path is the OAuth `client_id` of the developer app.
- Per-user breakdowns include internal **`endUserId`** (PymtHouse UUID) and the builder’s **`externalUserId`** for correlation.

### Authentication

| Mode | Description |
| --- | --- |
| **Confidential client (required)** | `Authorization: Basic base64(client_id:client_secret)` — M2M only on Builder/legacy usage paths |
| **Provider session** | Dashboard usage goes through Internal `/api/v1/internal/dashboard/usage` and `/api/v1/internal/me/usage/requests` (not Builder `/apps/…/usage*`) |

Requests that fail auth or tenant match receive **`404 Not Found`** (not `401`/`403`) to avoid leaking whether a `client_id` exists.

### Query parameters (all optional)

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `startDate` | ISO 8601 | — | Inclusive lower bound on `usage_records.created_at` |
| `endDate` | ISO 8601 | — | Inclusive upper bound |
| `groupBy` | `none` \| `user` \| `pipeline_model` \| `daily_pipeline` \| `manifest` | `none` | `user` adds `byUser`; `pipeline_model` adds `byPipelineModel`; `daily_pipeline` adds `byDailyPipeline` (requires `userId`, OpenMeter DAY windows); `manifest` adds `byManifest` (per-stream USD / Wei / billable seconds) |
| `userId` | string | — | Filter to one internal **`usage_records.user_id`** (not `externalUserId`) |
| `gatewayRequestId` | string | — | When set, filters billing events to that gateway request and may include `events` detail |

Invalid dates return `400 Bad Request`. Resolve `externalUserId` → internal id via the Builder user listing or a prior `groupBy=user` response.

### Response shape (`200 OK`)

```json
{
  "clientId": "app_f4c21e7ac5f35d3e91bfad7f",
  "period": {
    "start": "2026-01-01T00:00:00.000Z",
    "end":   "2026-12-31T23:59:59.999Z"
  },
  "totals": {
    "requestCount": 1423,
    "totalFeeWei":  "128750000000000000"
  },
  "byUser": [
    {
      "endUserId":      "5d2b...-uuid",
      "externalUserId": "user-123",
      "requestCount":   42,
      "feeWei":         "3750000000000000"
    }
  ]
}
```

- **`totalFeeWei`** and **`feeWei`** are **decimal strings of wei** (use BigInt-safe parsing; they may exceed `Number.MAX_SAFE_INTEGER`).
- **`byUser`** appears only when `groupBy=user`. Records with no user roll up under `endUserId: "unknown"` and `externalUserId: null`.

### Usage examples

```bash
export BASE_URL="http://localhost:3001"
export CLIENT_ID="app_yourClientId"
export CLIENT_SECRET="pmth_cs_yourSecret"
```

App-level totals:

```bash
curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/builder/apps/${CLIENT_ID}/usage"
```

Per-user breakdown:

```bash
curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/builder/apps/${CLIENT_ID}/usage?groupBy=user"
```

Date window:

```bash
curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/builder/apps/${CLIENT_ID}/usage?startDate=2026-01-01T00:00:00.000Z&endDate=2026-12-31T23:59:59.999Z"
```

Filter by internal user id:

```bash
export USER_ID="internal-app-user-uuid"

curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/builder/apps/${CLIENT_ID}/usage?userId=${USER_ID}"
```

**Security:** Do not call the Usage API from a browser with Basic auth; keep secrets server-side.

### Usage data model (`usage_records`)

| Column | Meaning |
| --- | --- |
| `user_id` | Internal `endUserId`; `null` if unattributed |
| `fee` | Wei as decimal string; summed into responses |
| `created_at` | Used for `startDate` / `endDate` filters |

---

## Billing API

Current-cycle **billing snapshot** and **plan CRUD** for a developer app. Full field-by-field reference: Mintlify pages in `pymtdocs/docs/integration/` (see document header).

### Network cost and USD valuation

PymtHouse stores two distinct monetary representations:

- **Wei** — the canonical, exact on-chain unit. All `*Wei` fields are decimal strings.
- **USD micros** — integer strings representing US dollars × 10⁶ (e.g. `1000000` = $1.00). USD values are computed from the ETH/USD oracle at the moment each ticket is signed and are **never recomputed retroactively**.

ETH convenience fields (e.g. `networkFeeEth`, `ownerChargeEth`) are decimal strings derived from the stored wei.

### ETH/USD oracle

The billing oracle uses the livepeer/naap public-exchange pattern (PR #283):

1. Fresh `price_oracle_snapshots` DB cache (5-minute TTL)
2. Live Binance `ETHUSDT` ticker
3. Live Kraken `XETHZUSD` ticker
4. Stale DB cache
5. `ETH_USD_PRICE` environment variable
6. Default fallback `3000`

The oracle source and observation timestamp are stored with each transaction so every USD value can be audited.

**Endpoint:** `GET /api/v1/prices/eth-usd`

Returns `{ ethUsd: { priceUsd, source, observedAt, isFallback } }`.

### Trusted pipeline/model attribution

Billable **`usage_billing_events`** rows are created when the signing request resolves to a full pipeline **and** model constraint for billing. Price evidence (`priceWeiPerUnit` / `pixelsPerUnit` and orchestrator address) comes from the **negotiated ticket** on the request (decoded orchestrator info), i.e. the price agreed with the orchestrator by **`python-gateway`** before signing — PymtHouse does **not** call NaaP on this hot path.

1. **Billing constraint:** `pipeline` + `modelId` on the payment request (from the `python-gateway` metadata envelope or a direct API caller), **or** base64 **`capabilities`** (`net.Capabilities`) from which PymtHouse can derive a single pipeline/model (same shape the Go remote signer uses). Billing requires both fields for **`usage_billing_events`**.
2. **No NaaP fetch on signing:** direct DMZ signing does not load dashboard pricing for validation.
3. **Ledger insert:** When a billing constraint is present, PymtHouse records **`usage_billing_events`** using the signed ticket units and a **`pipeline_model_constraint_hash`** over `{ pipeline, modelId, orchAddress, priceWeiPerUnit, pixelsPerUnit }`. **`price_validation_status`** is **`matched`** in that case.
4. **Diagnostics:** **`transactions`** always records metering when the signer succeeds and `feeWei > 0`. If pipeline is present but `modelId` cannot be resolved for billing, **`price_validation_status`** is **`missing_constraint`** and no **`usage_billing_events`** row is written. Signing still succeeds regardless.

**Usage API:** `groupBy=pipeline_model` aggregates from **`usage_billing_events`**, so breakdown rows appear for new traffic that includes `pipeline` + `modelId` (or derivable capabilities) on each payment.

#### Gateway payment metadata contract

`python-gateway` embeds these fields in each `/generate-live-payment` payload when attribution metadata is provided:

```json
{
  "paymentMetadataVersion": "2026-04-usage-attribution-v1",
  "attributionSource": "pymthouse_gateway",
  "gatewayRequestId": "job-or-session-id",
  "pipeline": "text-to-image",
  "modelId": "stabilityai/sdxl"
}
```

PymtHouse uses these fields for attribution and billing-event grouping together with the negotiated ticket price from the request. The go-livepeer remote signer is not required to sign pipeline/model metadata for v1.

### Network catalog route

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/pipeline-catalog` | Network pipeline catalog from remote-signer `GET /discover-orchestrators` (cached 5 min). Used by Plans UI dropdowns. |

### Usage API — pipeline/model grouping

`GET /api/v1/builder/apps/{clientId}/usage` (legacy `/api/v1/apps/{clientId}/usage`) supports:

| Parameter | Description |
| --- | --- |
| `groupBy=pipeline_model` | Aggregate by validated pipeline/model. |
| `groupBy=user` | Aggregate by app user (existing behaviour). |
| `gatewayRequestId=...` | Filter and return per-record billing event detail for a specific gateway job. |

Response totals now include:

| Field | Description |
| --- | --- |
| `totalFeeWei` | Total network fee (existing). |
| `totalFeeEth` | Decimal ETH. |
| `networkFeeUsdMicros` | Transaction-time USD micros (network cost from signer meter). |
| `ownerChargeWei` | Network fee + platform cut. |
| `ownerChargeUsdMicros` | Transaction-time USD micros. |
| `platformFeeWei` | PymtHouse platform cut. |

Retail totals (`endUserBillableUsdMicros`) on Postgres-backed usage rows mirror network cost for diagnostics; **authoritative retail** is computed by OpenMeter from synced plan rate cards and invoices.

### Billing summary

**Endpoint:** `GET /api/v1/apps/{clientId}/billing`

Returns the active plan, subscription period, aggregated usage, per-day timeline, overage, **owner cost breakdown** (network fee + platform fee + total), **retail breakdown** (included allowance consumed vs remaining), and **pipeline/model breakdown** from validated `usage_billing_events`.

#### Plan fields (new)

| Field | Description |
| --- | --- |
| `includedUsdMicros` | Subscription usage allowance in USD micros (e.g. `10000000` = $10.00). |
| `billingCycle` | `"monthly"` (default). |
| `discoveryProfileId` | Optional FK to legacy **`discovery_profiles`** rows. Omitted from billing summary payloads today; may still appear on **`GET .../plans`**. |

#### Capability bundle fields (legacy)

| Field | Description |
| --- | --- |
| `overageRateUsd` | Plan-level retail USD per network USD-micro (decimal string, e.g. `0.0000015` = 50% markup over pass-through). Synced to OpenMeter usage rate cards. |
| `capabilities[].retailRateUsd` | Per pipeline/model retail override (decimal USD per micro). Creates filtered OpenMeter features + rate cards on plan publish. |

### Merchant billing (OpenMeter behind Builder API)

Tenants never receive `OPENMETER_API_KEY` or direct OpenMeter dashboard access. All billing mutations and reads go through Builder API routes backed by `src/lib/openmeter/*`.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/v1/apps/{clientId}/billing/stripe` | Provider session | Merchant Connect status (`stripeConnectedAccountId`, charges/payouts flags, `applicationFeeBps`, `billingMode`, `endUserCap`, `activation`) + OM profile ids. `connectPlanes.live` / `connectPlanes.sandbox` report each plane's parked onboarding (`stripeConnectedAccountId`, `chargesEnabled`, `detailsSubmitted`, `connectedAt`, `ready`) or `null` when that plane was never set up — the active one is whichever `stripeLivemode` selects. `liveUsesTestKey` is true when the server's live key is a Stripe test key, so Live moves no real money. |
| `POST` | `/api/v1/apps/{clientId}/billing/stripe/connect` | App **owner** or platform admin | Start merchant Connect via Account Links: `{ mode?: "account_link", stripeLivemode?: boolean }` (default mode `account_link`). `stripeLivemode` is the Payments Live/Sandbox toggle; persist it before creating the Connected Account so Live onboarding does not fall through to the sandbox default. Reuses the plane's parked Connected Account when one exists, otherwise creates an Express/Accounts v2 account; returns Stripe-hosted `{ url }`. If the app changes owners or another request changes the active account or mode during onboarding, the response is 409 without a URL. Reload billing settings before retrying. `mode: "oauth"` is rejected. |
| `POST` | `/api/v1/apps/{clientId}/billing/stripe/account-link` | App owner/admin | Refresh the Stripe Account Link for incomplete onboarding. Returns 409 without a URL if the owner or active account changes during the request. |
| `POST` | `/api/v1/apps/{clientId}/billing/stripe/dashboard-link` | App **owner** or platform admin | Return `{ url }` to manage the active plane's Connected Account in Stripe: a single-use login link for Express accounts, otherwise the Stripe Dashboard. 409 when that plane has no account or the owner or active account changes during the request. |
| `PATCH` | `/api/v1/apps/{clientId}/billing/stripe` | App owner/admin | Update `progressiveBilling`, `softNegativeUsdMicros`, `invoiceLeadUsdMicros`, `applicationFeeBps`, `billingMode`, `stripeLivemode`, `supplierTaxId`, and/or `endUserCap`. `supplierTaxId` belongs to the merchant the app uses on the active plane, or on the `stripeLivemode` plane when both are sent, and reaches every app on that merchant; 409, and nothing in the request is applied, when the app has no Connected Account there. Also 409 when the app gets a new owner during the request: read the settings again before retrying. Send `progressiveBilling` separately from `supplierTaxId`, `billingMode`, and `stripeLivemode` (400 if combined). You can still update it with the overage limit. A supplier sync failure after a successful save is retried on the next Stripe status refresh or account update. Do not send `billingMode` and `stripeLivemode` in the same body (400) — merchant readiness is judged against the active plane, so switch first, then set mode. `stripeLivemode` moves the app between the sandbox and live Stripe planes: the plane being left is parked (its Connected Account, capability flags, and `connectedAt` survive) and the target plane's parked row is restored and re-synced from Stripe, so sandbox → live → sandbox needs no re-onboarding. The response carries `stripeLivemodeSwitch` (`changed`, `livemode`, `accountId`, `ready`); `accountId: null` means that plane still needs onboarding, and an app left in `billingMode: "merchant"` on an unready plane cannot sell paid plans until it finishes. `softNegativeUsdMicros` is the app-wide overage limit — the unbilled debt a subject may accrue while spendable is $0 (mint/signer deny at/above). It must be `0` (no limit) or at least `2000000` ($2.00); smaller limits deadlock, because every invoice raised on the way there falls under Stripe's $0.50 minimum charge. Unset (null) reads as the `2000000` ($2.00) default, so an app never grants unbounded debt unless the owner explicitly sets `0`. `invoiceLeadUsdMicros` overrides the debt level that triggers an invoice, which otherwise derives as `min(ceiling / 2, $5)`. Switching to `merchant` requires Connect ready (`charges_enabled` + `details_submitted`). Otherwise it is a 400, or a 409 when the Connected Account changed during the check, and nothing is applied. Mode switches are **mint-forward** only (identity / provision / customer caches ≈ 300s + live signer JWT TTL); response includes `billingModeEffectiveAt`. Already-ingested usage stays on the customer it was billed to. |
| `GET` | `/api/v1/apps/{clientId}/billing/state` | **M2M Basic only** | Canonical spend posture for a subject — see [Billing state](#billing-state) |
| `POST` | `/api/v1/apps/{clientId}/billing/collect` | **M2M Basic only** | Raise an invoice for a subject's unbilled usage now, instead of waiting for the trigger or the daily sweep |
| `GET` | `/api/v1/apps/{clientId}/billing/wallet` | **M2M Basic only** | Prepaid balance, payment-method status, merchant `autoTopUp` prefs, active Pay-Per-Use plans, and the embedded `billingState` |
| `PATCH` | `/api/v1/apps/{clientId}/billing/wallet` | **M2M Basic only** | Merchant end-user auto-top-up: `{ externalUserId, enabled, amountUsd? }` ($1–$10,000; default $10). Requires a default card. |
| `POST` | `/api/v1/apps/{clientId}/billing/wallet/top-up` | **M2M Basic only** | Payment-mode Stripe Checkout to add prepaid credit ($1–$10,000) |
| `DELETE` | `/api/v1/apps/{clientId}/billing/stripe` | App **owner** or platform admin | Disconnect merchant Connect (+ clear OM Stripe profile ids). Drops only the **active** plane's onboarding — the other plane stays parked and is restored by a `stripeLivemode` switch. Use the switch, not disconnect, to move between sandbox and live. |
| `GET` | `/api/v1/apps/{clientId}/billing/invoices` | Provider session (read) | Tenant-scoped invoice list (DTO mapped from OpenMeter) |
| `POST` | `/api/v1/apps/{clientId}/billing/checkout` | Provider session / M2M | End-user checkout (requires merchant + Connect ready when `ACTIVATION_GATE_MODE` is `enforce_revenue` or `enforce`) |
| `GET` | `/api/v1/apps/{clientId}/billing/tiers` | **M2M Basic only** | List selectable **Owner Paid** tiers (same catalog as session `/api/v1/me/billing/owner-tiers`) |
| `GET` | `/api/v1/apps/{clientId}/billing/subscription` | **M2M Basic only** | Owner-wallet switching status: live Paid key, pending Starter downgrade, payment-method readiness |
| `PUT` | `/api/v1/apps/{clientId}/billing/subscription` | **M2M Basic only** | `{ planKey, confirm: true }` — Starter→Paid or Paid→Paid (idempotent durable op; same codes as session `POST …/me/billing/upgrade-paid`) |
| `DELETE` | `/api/v1/apps/{clientId}/billing/subscription` | **M2M Basic only** | `{ confirm: true }` — schedule Sandbox Starter at end of cycle |
| `DELETE` | `/api/v1/apps/{clientId}/billing/subscription/pending-change` | **M2M Basic only** | `{ confirm: true }` — cancel a pending Starter downgrade |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api/v1/apps/{clientId}/billing/payment-methods` | **M2M Basic only** | List / setup-checkout / set-default / unlink payment methods on the **app owner** wallet. Attach PM ≠ Paid — Upgrade still requires explicit `confirm` |
| `GET` | `/api/v1/apps/{clientId}/users/{externalUserId}/invoices` | M2M / provider | End-user invoice list (`{ items, page, pageSize, totalCount }`). With `billingMode=merchant`, or when users pay through Stripe Connect only (`connectPaymentsOnly` on the app, or `STRIPE_CONNECT_PAYMENTS_ONLY=1` for all apps): invoices and payments on every Stripe account of the app's current mode (live or sandbox) that billed the user, including accounts the app has since replaced or disconnected. Otherwise: that app user's OpenMeter customer. Not merchant provider-session `/billing/invoices` |
| `GET` | `/api/v1/apps/{clientId}/users/{externalUserId}/invoices/{invoiceId}/hosted-url` | M2M / provider | Stripe `{ hostedInvoiceUrl?, invoicePdf? }` for one invoice scoped to that app user |
| `GET`/`POST` | `/api/v1/apps/{clientId}/users/{externalUserId}/payment-methods` | M2M / provider | List cards / setup-only Checkout for the **end-user** Stripe customer (does not change plan) |
| `POST` | `/api/v1/apps/{clientId}/users/{externalUserId}/subscription/change` | M2M / provider | Switch plan via Konnect change; paid targets may return Connect `checkoutUrl`. A **priced target** is gated by `sell_paid_plans` under `enforce_revenue`/`enforce` and denied with `stripe_connect_required`; free, Starter, and draft targets are never gated, so migrating users off a phased-out paid plan stays possible after switching to `owner_rollup` |

**Owner Paid M2M vs session:** human owners still use verb-style `/api/v1/me/billing/*` (`upgrade-paid`, `downgrade-to-starter`, …) + `/billing/upgrade` UI. Confidential backends use the RESTful `/api/v1/apps/{clientId}/billing/{tiers,subscription,payment-methods}` resources above (M2M Basic; subject = `app.ownerId`). Admin tier catalog CRUD stays on `/api/v1/admin/billing/owner-tiers*` and is not part of Builder M2M.

### Billing state

`GET /api/v1/apps/{clientId}/billing/state` answers the three questions an integrator has about a subject: can it spend right now, how much room is left, and what happens next. Merchant apps must pass `externalUserId`; owner-rollup apps may pass one to scope unbilled debt to a single subject. The same object is embedded as `billingState` in `GET …/billing/wallet` and returned by `POST …/billing/collect`, so a read and a rejection never disagree.

Every amount is a `Money` object — `{ usdMicros, usd, currency }` — because `app_billing_config.default_currency` drives settlement and a bare `usdMicros` on the wire loses that.

```json
{
  "asOf": "2026-08-08T03:14:00.000Z",
  "subject": { "type": "end_user", "externalUserId": "user-123", "billingMode": "merchant" },
  "status": "at_risk",
  "canSpend": true,
  "reason": null,
  "funding": {
    "prepaid": { "usdMicros": "0", "usd": "0.00", "currency": "USD" },
    "included": { "usdMicros": "0", "usd": "0.00", "currency": "USD" },
    "includedUsage": {
      "total": { "usdMicros": "5000000", "usd": "5.00", "currency": "USD" },
      "remaining": { "usdMicros": "0", "usd": "0.00", "currency": "USD" },
      "consumed": { "usdMicros": "5000000", "usd": "5.00", "currency": "USD" },
      "resetsAt": "2026-09-01T00:00:00.000Z",
      "sourcePlan": { "id": "plan_starter", "name": "Starter", "type": "free" }
    },
    "spendable": { "usdMicros": "0", "usd": "0.00", "currency": "USD" },
    "net": { "usdMicros": "-6000000", "usd": "-6.00", "currency": "USD" },
    "overage": {
      "eligible": true,
      "ceiling": { "usdMicros": "10000000", "usd": "10.00", "currency": "USD" },
      "unbilledDebt": { "usdMicros": "6000000", "usd": "6.00", "currency": "USD" },
      "remaining": { "usdMicros": "4000000", "usd": "4.00", "currency": "USD" },
      "utilizationBps": 6000,
      "debtSource": "gathering_invoice"
    }
  },
  "collection": {
    "mode": "progressive_invoice",
    "collector": "settlement_connect",
    "paymentMethod": { "hasDefault": true, "brand": "visa", "last4": "4242" },
    "nextAction": "awaiting_settlement",
    "leadThreshold": { "usdMicros": "5000000", "usd": "5.00", "currency": "USD" },
    "minimumCharge": { "usdMicros": "500000", "usd": "0.50", "currency": "USD" },
    "cycle": "MONTH",
    "collectionInterval": "DAY",
    "lastRaisedAt": "2026-08-08T02:59:00.000Z",
    "nextRaiseEligibleAt": "2026-08-08T03:04:00.000Z"
  },
  "explain": {
    "headline": "Collecting recent usage",
    "detail": "An invoice for your recent usage is being collected. $4.00 of your $10.00 spending buffer is left; requests keep working unless the buffer runs out first.",
    "docsUrl": "https://docs.pymthouse.com/billing/pay-as-you-go"
  }
}
```

`explain` is customer-facing copy the API owns, so the dashboard, the admin app and your own UI say the same thing without each inventing wording. It never uses internal ledger terms — the ceiling reads as a spending buffer, not "soft negative".

**Funding waterfall:** spendable capacity is **included usage → prepaid credits → spending buffer / invoice**. `funding.includedUsage` is the live plan's rate-card `discounts.usage` for the current period (`total` / `remaining` / `consumed` / `resetsAt` / `sourcePlan`). `funding.included` is an alias of `includedUsage.remaining` for one release. Prepaid credits are never labeled as included usage.

**`funding.net`** is the one signed field in this response — every other `Money` floors at `$0.00` because it represents a quantity that cannot sensibly go negative (remaining credit, an invoice total). `net` is `spendable − unbilledDebt`: while spendable credit remains it just equals `spendable`, but once debt outruns it (a raised invoice failed to collect, or debt is approaching/at the ceiling) it goes negative and stays negative until the debt clears — the honest "do I owe money right now" number, instead of `spendable` reading `$0.00` as if nothing were owed. `null` exactly when `overage.debtSource` is `"unavailable"`.

#### Status

| `status` | `canSpend` | Meaning |
| --- | --- | --- |
| `active` | `true` | Prepaid credits or included plan usage remain. Usage draws those down first. |
| `overage` | `true` | Credits are gone. Usage is invoiced automatically as it accrues. |
| `at_risk` | `true` | Debt has entered the lead window, so an invoice has been raised and is being collected. Requests keep working while the buffer lasts. This is exactly the invoice trigger's condition, so the warning a customer sees is the event that raised the invoice. |
| `blocked` | `false` | Mint and signer refuse requests. `reason` says why. |

Debt is read from the OpenMeter gathering invoice (`debtSource: "gathering_invoice"`) and falls back to a meter sum net of remaining included usage (`"meter_estimate"`). When neither is available `debtSource` is `"unavailable"`, `unbilledDebt` is `null`, and the state reports the permissive posture rather than inventing a block — the gate does its own authoritative lookup at mint time.

#### Reason codes

`reason` is set only when `status` is `blocked`. The same codes appear as an additive `reason` field on the OAuth `402` from the signer-token mint (alongside the existing `error` code, which keeps its OAuth meaning), so a client can branch on one vocabulary.

| `reason` | `nextAction` | Cause |
| --- | --- | --- |
| `no_payment_method` | `add_payment_method` | Credits exhausted and no default card on file, so usage cannot be billed. |
| `overage_not_available` | `add_funds` | Credits exhausted and this account is not overage-eligible (for example the sandbox Starter's hard gate). |
| `debt_ceiling_reached` | `awaiting_settlement` | Unbilled debt hit the overage limit while payment is still being collected. Clears on its own once the invoice settles. |
| `billing_unavailable` | `none` | Allowance could not be confirmed upstream. Usually transient. |
| `agent_not_funded` | `none` | A network agent (`agent:…`) has no prepaid credit left. Agents get no included usage. Signer tokens only: the worker answers its own `402`. Never a billing state; see [onboarding](onboarding.md#agent-network-registration-headless). |
| `signing_moved` | `none` | The app's balance is in the M4 clearinghouse, so this signer refuses it at every balance. Run work through the worker with a router token (`POST /api/v1/oidc/token` with the worker as `resource`). The mint answers `409` with `error: "signing_moved"`; the remote signer answers `483`. Never a billing state. |

#### Collection timing

Money moves in two ways, both outside the mint path:

- **By amount.** When unbilled debt enters the lead window (`collection.leadThreshold`, default `min(ceiling / 2, $5)`), PymtHouse asks settlement to raise that customer's pending gathering lines into a real invoice (`POST /requests/collect` on the settlement producer). Settlement's per-customer Kafka lane executes the raise — serialized against any other raise already in flight for the same customer — then advances it the same as before; settlement (merchant Connect) or the OpenMeter Stripe app (owner) then collects asynchronously.
- **By time.** The app's OpenMeter billing profile uses anchored `DAY` collection alignment (`collection.collectionInterval`), so anything still gathering is swept daily even if it never reaches the lead threshold.

Debt under `collection.minimumCharge` ($0.50, Stripe's floor) is never invoiced — such an invoice could only ever become a stuck draft. That floor is why the overage limit must be at least $2.00: the limit has to leave room for an invoice to be raised, settled and cleared before the gate locks the subject out.

`POST …/billing/collect` requests a raise now, bypassing the lead window and asking settlement to push past OpenMeter's collection period and approval delay too. It is idempotent within the trigger cooldown, so a retry returns `rate_limited` with the current state rather than queuing a duplicate raise. `outcome: "queued"` means settlement accepted the request onto its lane, not that an invoice exists yet — settlement raises it asynchronously, so watch `billingState` (returned alongside the outcome) or billing history for the invoice to land rather than treating this response as the final word.

| `outcome` | Meaning |
| --- | --- |
| `queued` | Settlement accepted the raise request onto its per-customer Kafka lane. `invoiceIds` is always empty — the invoice, if any, is created asynchronously; read it back from billing history or `billingState`. |
| `skipped` | Nothing to invoice, or debt is under the minimum charge. |
| `rate_limited` | A raise for this subject already happened inside the cooldown. |
| `unavailable` | The OpenMeter admin client or settlement's collect endpoint is not configured in this environment. |
| `error` | The request to settlement failed (`502`). |

### App activation gate

Controlled by `ACTIVATION_GATE_MODE` (`off` \| `log` \| `enforce_revenue` \| `enforce`, default `off`). See [`docs/activation-gate.md`](./activation-gate.md).

| Mode | Behaviour |
| --- | --- |
| `off` | Resolve + expose `activation` on `GET /api/v1/apps/{id}`; never deny |
| `log` | Would-deny writes `activation_gate_would_deny` audit rows; still allow |
| `enforce_revenue` | Deny priced plan activate + checkout + priced `subscription/change` targets without merchant Connect readiness |
| `enforce` | Also deny new end-user provisioning when owner wallet is empty or `endUserCap` is reached |

`GET /api/v1/apps/{id}` includes an `activation` object:

```json
{
  "clientId": "app_…",
  "billingMode": "owner_rollup",
  "connectReady": false,
  "canProvisionEndUsers": true,
  "canSellPaidPlans": false,
  "reason": "stripe_connect_required",
  "endUserCap": 10000,
  "appUserCount": 3
}
```

Denial responses use RFC 9457 problem details (`Content-Type: application/problem+json`) with machine-readable `code`:

| Condition | Status | `code` |
| --- | --- | --- |
| Owner wallet empty and no payment method on file | `402` | `owner_payment_method_required` |
| Per-app user cap reached | `403` | `end_user_cap_reached` |
| Paid plan / checkout / plan change without Connect | `403` | `stripe_connect_required` |
| Connect started, capabilities not yet granted | `403` | `stripe_connect_pending` |

**Hybrid billing:** OpenMeter meters usage and owns subscriptions. End-user Checkout/invoices use the merchant Connected Account (direct charges + optional `applicationFeeBps`) when `stripeChargesEnabled`. Until then, OM Stripe Checkout remains a fallback unless `connectPaymentsOnly` (or `STRIPE_CONNECT_PAYMENTS_ONLY=1`). With `ACTIVATION_GATE_MODE=enforce_revenue|enforce`, checkout requires `billingMode=merchant` and Connect readiness (`charges_enabled` + `details_submitted`).

**Connect webhooks:** Point a Stripe (Connect) webhook at `POST /webhooks/stripe` with `STRIPE_WEBHOOK_SECRET` and subscribe to `account.updated` so `charges_enabled` / `payouts_enabled` / `details_submitted` stay in sync without waiting for a Payments page refresh.

**Cutover:**
```bash
npm run stripe:connect-cutover -- --client-id app_x          # dry-run
npm run stripe:connect-cutover -- --client-id app_x --apply
npm run stripe:connect-cutover-audit
```

**Stripe Connect by backend (legacy OM install):**

| Backend | Notes |
| --- | --- |
| **Konnect** | OM Stripe app still used for Starter / platform metering until cutover; merchant retail is Connect `acct_…` |
| **Self-hosted** | Same hybrid model |

**Starter billing:** Starter remains on the platform OM Stripe profile until `stripe:connect-cutover` maps merchant-owned `cus_…` rows. Payment methods are not cloned across accounts — cutover logs `needs_checkout`.

**Plan phase-out:** Set `status: "phase_out"` on `PUT …/plans` (optional `replacementPlanId`, `phaseOutAt`). Existing OpenMeter subscriptions keep working; **new** checkout/change targets must be `status: "active"`. `GET …/users/{externalUserId}/subscription` returns `plan.status`, `plan.phaseOutAt`, `plan.replacementPlanId`, and `actionRequired: "choose_new_plan"` when the subscribed plan is phased out or missing locally. Integrators render their own picker and call the change endpoint. `DELETE …/plans` returns **409** while the plan still has active OpenMeter subscribers — migrate first:

```bash
npm run openmeter:migrate-plan-subscribers -- --client-id app_x --from-plan <planId> [--to-plan <planId>] [--timing next_billing_cycle] [--apply]
```

Dry-run is the default; `--to-plan` defaults to `replacementPlanId` then the app Starter plan. Billing consistency audit flags `phase_out_subscribers_past_deadline` when subscribers remain after `phaseOutAt`.

**Plan → OpenMeter sync:** Publishing a paid plan (`status: active`) creates/updates an OpenMeter plan keyed `{clientId}:{planId}` with flat subscription fee, included allowance on `network_fee_usd_micros`, and usage rate cards. Plans expose `openmeterPlanId`, `lastSyncedAt`, and `syncError` in the dashboard. Sync requires `OPENMETER_URL` / `OPENMETER_API_KEY`; Stripe Connect is for invoicing/checkout, not for provisioning plans in OpenMeter. Stale `openmeterPlanId` values are recreated automatically when OpenMeter returns plan-not-found.

**Billing API v2 (loosely coupled):**

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/v1/apps/{clientId}/plans?apiVersion=2` | Returns `products[]` (`BillingProduct` DTOs with `sync`, `capabilities[].effectiveRetailRateUsd`) |
| `POST` | `/api/v1/apps/{clientId}/plans/{planId}/sync` | Explicit OpenMeter sync command |
| `GET` | `/api/v1/apps/{clientId}/signer/routing` | Direct DMZ signing + webhook routing config |
| `GET` | `/api/v1/apps/{clientId}/users/{externalUserId}/allowances` | Konnect credits/balance (`live`, `pending`, `settled`) |
| `GET` | `/api/v1/apps/{clientId}/users/{externalUserId}/subscription` | End-user subscription read model (`actionRequired`, `plan` phase-out fields) |
| `POST` | `/api/v1/apps/{clientId}/users/{externalUserId}/subscription/change` | Switch plan (Konnect change + optional checkout) |

**Retail validation:** `GET .../usage?include=retail&groupBy=pipeline_model` estimates `endUserBillableUsdMicros` from active plan retail rates (network meter × configured retail $/micro). Authoritative invoicing remains OpenMeter after plan sync.

**Signer metering:** Production metering is async via Kafka collector (`create_signed_ticket` -> OpenMeter). The signing hot path no longer depends on synchronous OpenMeter writes after cutover.

**Implementation:** [`src/lib/openmeter/plans-sync.ts`](../src/lib/openmeter/plans-sync.ts), [`src/lib/openmeter/customers.ts`](../src/lib/openmeter/customers.ts), [`src/lib/openmeter/invoices.ts`](../src/lib/openmeter/invoices.ts), [`src/lib/openmeter/usage-read.ts`](../src/lib/openmeter/usage-read.ts), [`src/lib/provider-apps.ts`](../src/lib/provider-apps.ts) (`canManageMerchantBilling`).

### Authentication (billing summary)

| Mode | Description |
| --- | --- |
| **Confidential client** | `Authorization: Basic base64(m2m_id:m2m_secret)` — same tenant rules as Usage API |
| **Provider session** | App owner, platform admin, or `providerAdmins` team member |

Failures use **`404 Not Found`** when auth or tenant match fails (same anti-enumeration pattern as Usage API).

### Example (billing summary)

```bash
curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/apps/${CLIENT_ID}/billing"
```

### Example (usage groupBy=pipeline_model)

```bash
curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  "${BASE_URL}/api/v1/builder/apps/${CLIENT_ID}/usage?groupBy=pipeline_model"
```

### App metadata (integrator read)

**Endpoint:** `GET /api/v1/apps/{clientId}`

| Auth | Description |
| --- | --- |
| **M2M Basic** (path `{clientId}` must match the authenticated public `app_…` id) | Minimal app descriptor for integrators. |
| **Provider session** | Full app record (OIDC client config, domains, edit flags) — unchanged dashboard behavior. |

**M2M response** (subset):

```json
{
  "clientId": "app_…",
  "name": "My App",
  "status": "approved",
  "billingPattern": "app_level",
  "allowedScopes": "sign:job users:read …"
}
```

What the network offers comes from discovery (`DISCOVERY_URL`, the signer's `/discover-orchestrators`), not this route: `GET /api/v1/pipeline-catalog`, or the hosted MCP's `list_capabilities` and `query_orchestrators`.

**Implementation:** [`src/app/api/v1/apps/[id]/route.ts`](../src/app/api/v1/apps/[id]/route.ts).

### Network Price plan

Each app has exactly one undeletable **Network Price** plan row (`plans.is_network_default = true`): every pipeline and model on the network, at the live network rate. It has no settings to edit. **Custom billing plans** only carry pricing overrides on specific pipeline/model capabilities.

The per-app network capability manifest (`GET`/`PUT …/manifest`) and its Network Price exclusions were removed: nothing enforced them on signing, and the only reader outside PymtHouse has been retired. The `plans.discovery_excluded_capabilities` column is no longer read or written and is dropped in a later release.

**Implementation:** [`src/lib/network-default-plan.ts`](../src/lib/network-default-plan.ts), [`src/lib/network-catalog.ts`](../src/lib/network-catalog.ts).

### Discovery profiles (legacy, provider session + M2M read)

Legacy **discovery_profiles** / **`discovery_profile_bundles`** APIs remain for backward compatibility. **Billing plans** may still reference **`discoveryProfileId`** until fully migrated.

**Base path:** `/api/v1/apps/{clientId}/discovery-profiles`

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/discovery-profiles` | **M2M Basic** or provider session | List profiles with resolved `policy` and `capabilities[]` (`pipeline`, `modelId`, `discoveryPolicy`) |
| `POST` | `/discovery-profiles` | Provider session only | Create profile: `name` (required), optional `policy`, optional `capabilities[]` with `{ pipeline, modelId, discoveryPolicy }` only |
| `GET` | `/discovery-profiles/{profileId}` | **M2M Basic** or provider session | One profile |
| `PUT` | `/discovery-profiles/{profileId}` | Provider session only | Update `name`, `policy`, and/or replace `capabilities[]` |
| `DELETE` | `/discovery-profiles/{profileId}` | Provider session only | Delete profile; **`409`** if any plan still references it |

**Implementation:** [`src/app/api/v1/apps/[id]/discovery-profiles/route.ts`](../src/app/api/v1/apps/[id]/discovery-profiles/route.ts), [`src/app/api/v1/apps/[id]/discovery-profiles/[profileId]/route.ts`](../src/app/api/v1/apps/[id]/discovery-profiles/[profileId]/route.ts).

### Plans (provider session + M2M read)

**Base path:** `/api/v1/apps/{clientId}/plans`

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/v1/apps/{clientId}/plans` | **M2M Basic** (same pattern as billing: path `{clientId}` = public `app_…` id, credentials must resolve to that app) **or** provider dashboard session | List plans and capability bundles. Each row includes **`isNetworkDefault`**, **`isStarterDefault`**, and a display **`name`** (Starter/Network defaults never leak their internal seed names). Optional legacy **`discoveryProfileId`** and resolved **`discoveryPolicy`** when a profile is linked. |
| `GET` / `PUT` | `/api/v1/apps/{clientId}/starter-plan` | Provider session only | Read or update the app’s free-tier Starter plan. `PUT` accepts any of **`name`**, **`status`** (`active` \| `draft`), **`includedUsdMicros`**. `draft` disables auto-enrollment and new subscribe/change-to; existing subscribers keep the plan. **`PUT` on the Starter id via `/plans`** returns **`400`**. |
| `POST` | `/api/v1/apps/{clientId}/plans` | Provider session only | Create **custom** plan (`name` required; reserved names **`Network Discovery`** / the current Starter display name / internal default names rejected). **`is_network_default`** cannot be set. Optional legacy **`discoveryProfileId`**. Each **`capabilities[]`** entry is billing-only: `pipeline`, `modelId` (`"*"` allowed), legacy upcharge / max price fields — **not** `discoveryPolicy`. On publish (`status: active`), syncs to OpenMeter when configured. |
| `PUT` | `/api/v1/apps/{clientId}/plans` | Provider session only | Update plan (body must include `id`; optional **`capabilities`** replaces entire bundle set). **`is_network_default`** cannot be changed. **`PUT` on the Network Price plan id** returns **`400`**: it has nothing to edit. **`PUT` on the Starter default plan id** returns **`400`** — use **`PUT /starter-plan`**. Optional **`discoveryProfileId`** (`null` clears the link). Status may be **`draft`**, **`active`**, or **`phase_out`** (optional **`replacementPlanId`**, **`phaseOutAt`**). |
| `DELETE` | `/api/v1/apps/{clientId}/plans?planId=...` | Provider session only | Delete plan and its bundles. Deleting the **Network Price** / **Starter** default plan returns **`409`**. Returns **`409`** while active OpenMeter subscribers remain — phase out + migrate first. |

**`discoveryPolicy`** (optional JSON object on legacy profile-linked plans, aligned with NaaP orchestrator leaderboard plan inputs):

- `topN` — integer 1…1000  
- `sortBy` — `"latency"` \| `"price"` \| `"swapRate"` \| `"avail"`  
- `filters` — `{ gpuRamGbMin?, gpuRamGbMax?, priceMax?, maxAvgLatencyMs?, maxSwapRatio? }` (`maxSwapRatio` 0…1; `gpuRamGbMin` ≤ `gpuRamGbMax` when both set)

**Implementation:** [`src/app/api/v1/apps/[id]/billing/route.ts`](../src/app/api/v1/apps/[id]/billing/route.ts), [`src/app/api/v1/apps/[id]/plans/route.ts`](../src/app/api/v1/apps/[id]/plans/route.ts), [`src/app/api/v1/apps/[id]/starter-plan/route.ts`](../src/app/api/v1/apps/[id]/starter-plan/route.ts), [`src/lib/discovery-plans.ts`](../src/lib/discovery-plans.ts), [`src/lib/discovery-profile-resolve.ts`](../src/lib/discovery-profile-resolve.ts), [`src/lib/network-default-plan.ts`](../src/lib/network-default-plan.ts), [`src/lib/starter-default-plan.ts`](../src/lib/starter-default-plan.ts), [`src/lib/network-catalog.ts`](../src/lib/network-catalog.ts).

---

## End-to-end integration flows

### Recommended backend flow

1. Backend obtains a machine token via `client_credentials`.
2. Backend creates or upserts the external user via `/users`.
3. Backend issues a user-scoped JWT via `/users/{externalUserId}/token`.
4. Backend returns that JWT to the app session for the same external user.

```mermaid
flowchart LR
  A["1. client_credentials"] --> B["2. POST .../users"]
  B --> C["3. POST .../users/.../token"]
  C --> D["4. Deliver JWT to app session"]
```

For **RFC 8628 device login**, after step 3 call **`POST {issuer}/token`** with RFC 8693 token exchange and `resource=urn:pmth:device_code:<user_code>` as described in [Complete device authorization](#complete-device-authorization-rfc-8628--rfc-8693).

### Example (upsert user)

```bash
CLIENT_ID="app_1234567890abcdef"
CLIENT_SECRET="pmth_cs_..."

curl -sS -u "${CLIENT_ID}:${CLIENT_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"externalUserId":"user-123","email":"a@example.com","status":"active"}' \
  "https://your-pymthouse.example/api/v1/apps/${CLIENT_ID}/users"
```

---

## Security boundaries and privilege model

- **Tenant boundary** is enforced by matching `client_id` between the route path and the authenticated confidential client (and related checks in code).
- **User token scopes** are bounded by the parent app’s allowed scopes; **`admin`** escalation is blocked on user-token issuance.
- **Usage API and billing summary:** tenant isolation and `404` behavior reduce enumeration of valid apps.
- **Confidential secrets** must remain server-side only.

---

## Implementation checklist

- Register each integrating app as an OIDC client; use discovery metadata rather than hard-coded paths.
- Grant minimum scopes (`users:read`, `users:write`, `users:token`, etc.) per backend.
- Store and rotate client secrets via the app credentials endpoint (`/api/v1/apps/{clientId}/credentials`).
- Map one external user identifier to one Builder API user record.
- Migrate away from legacy `/api/v1/naap/*` routes to OIDC + Builder APIs.
- For usage attribution, populate `usage_records.user_id` when a request maps to a provisioned user; store fees as decimal wei strings.
- For pipeline/model billing, negotiated-ticket evidence is captured through the `/generate-live-payment` flow (or via the `python-gateway` metadata envelope). PymtHouse records `usage_billing_events` after off-path or asynchronous reconciliation of that evidence, while billing totals and plan management remain available via `GET /api/v1/apps/{clientId}/billing` and `/plans` respectively.
- For billing dashboards, call `GET /api/v1/apps/{clientId}/billing` for cycle totals, timeline, overage, and USD breakdown; manage plans via `/plans` from a trusted operator session.
- Use `groupBy=pipeline_model` on the Usage API to get per-pipeline/model ETH and USD breakdown.
- Ensure `(client_id, request_id)` uniqueness for usage rows where applicable.
- Do not attempt to recompute historical USD values using the current oracle rate; use the stored `*UsdMicros` fields.

---

## Implementation reference

**Builder and users**

- [`src/app/api/v1/apps/[id]/users/route.ts`](../src/app/api/v1/apps/[id]/users/route.ts)
- [`src/app/api/v1/apps/[id]/users/[externalUserId]/token/route.ts`](../src/app/api/v1/apps/[id]/users/[externalUserId]/token/route.ts)

**OIDC and token exchange**

- [`src/app/api/v1/oidc/[...oidc]/route.ts`](../src/app/api/v1/oidc/[...oidc]/route.ts)
- [`src/lib/oidc/browser-sign-in.ts`](../src/lib/oidc/browser-sign-in.ts) (signing out, and when an app is let in without asking)
- [`src/lib/oidc/device-token-exchange.ts`](../src/lib/oidc/device-token-exchange.ts)
- [`src/lib/oidc/gateway-token-exchange.ts`](../src/lib/oidc/gateway-token-exchange.ts)

**Auth and usage**

- [`src/lib/auth.ts`](../src/lib/auth.ts) (`authenticateAppClient`, JWT parsing)
- [`src/app/api/v1/builder/apps/[id]/usage/route.ts`](../src/app/api/v1/builder/apps/[id]/usage/route.ts) (canonical; legacy alias under `apps/[id]/usage`)
- [`src/app/api/v1/apps/[id]/billing/route.ts`](../src/app/api/v1/apps/[id]/billing/route.ts)
- [`src/app/api/v1/apps/[id]/plans/route.ts`](../src/app/api/v1/apps/[id]/plans/route.ts)
- [`src/lib/provider-apps.ts`](../src/lib/provider-apps.ts) (`getAuthorizedProviderApp`, `getProviderApp`)
- [`src/db/schema.ts`](../src/db/schema.ts) (`usageRecords`, `usageBillingEvents`, `priceOracleSnapshots`, `appUsers`)

**Billing oracle and catalog**

- [`src/lib/billing-runtime.ts`](../src/lib/billing-runtime.ts) (pipeline/model validation, USD micros)
- [`deploy/openmeter-collector/collector.yaml`](../deploy/openmeter-collector/collector.yaml) (Kafka → OpenMeter collector for `create_signed_ticket` events)
- [`src/lib/openmeter/`](../src/lib/openmeter/) (OpenMeter facade: customers, invoices, plans-sync, usage-read)
- [`src/lib/prices/public-exchange-spot.ts`](../src/lib/prices/public-exchange-spot.ts) (Binance/Kraken spot fetch)
- [`src/lib/prices/eth-usd-oracle.ts`](../src/lib/prices/eth-usd-oracle.ts) (ETH/USD oracle with DB cache)
- [`src/lib/network-catalog.ts`](../src/lib/network-catalog.ts) (remote-signer discover-orchestrators → pipeline catalog; TTL cache)
- [`src/app/api/v1/prices/eth-usd/route.ts`](../src/app/api/v1/prices/eth-usd/route.ts)
- [`src/app/api/v1/pipeline-catalog/route.ts`](../src/app/api/v1/pipeline-catalog/route.ts)

**Gateway payment metadata (cross-repo)**

- [`../python-gateway/src/livepeer_gateway/payment_metadata.py`](../../python-gateway/src/livepeer_gateway/payment_metadata.py) (canonical metadata envelope)
- [`../python-gateway/src/livepeer_gateway/payments_base.py`](../../python-gateway/src/livepeer_gateway/payments_base.py) (metadata embedded in payment payloads)
- [`../pymthouse-gateway/src/pymthouse_gateway/livepeer/lv2v.py`](../../pymthouse-gateway/src/pymthouse_gateway/livepeer/lv2v.py) (gateway attribution passed to python-gateway)

---

## Design notes

1. **`client_id` as the external app identifier** reduces ambiguity and avoids exposing internal foreign keys.
2. **Builder endpoints** keep internal FK usage server-side for relational integrity.
3. **User JWT issuance** is explicit and scoped — machine tokens do not implicitly inherit end-user privileges.
4. **Basic auth** remains supported for confidential server-to-server clients.
5. **OIDC** uses one registration model for all clients to avoid special-case trust paths.
6. **RFC 8693** preserves auditable token transitions for device binding and remote signer sessions.
7. **Usage totals** use wei strings to avoid JSON precision loss; **404** on usage and billing summary routes limits information leakage.
8. **Billing summary** collapses plan, subscription window, usage, daily timeline, overage, USD cost, and pipeline/model breakdown into one response; raw per-request data remains on the Usage API.
9. **USD micros** are computed once at signing time using the oracle ETH/USD snapshot and stored immutably; historical USD accuracy depends on oracle quality at signing time, not later queries.
10. **Fail-closed billing**: requests without a validated pipeline/model constraint do not generate billable usage events, preventing unattributed usage from accumulating silently.
11. **Attribution source** (`pymthouse_gateway`, `python_gateway`, `direct_api`) is stored with each billing event so reporting can distinguish gateway-originated usage from direct API integrations.

---

## Troubleshooting

### NextAuth session decrypt errors

If logs show repeated `JWT_SESSION_ERROR` or `JWEDecryptionFailed`:

- Keep `NEXTAUTH_SECRET` stable.
- Ensure `.env.local` is not unintentionally overriding `.env`.
- Clear browser cookies for the app origin and sign in again.
