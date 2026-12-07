# pymthouse Full Stack Quick Start

This guide starts the full local stack:
- Next.js app (UI + API) on `http://localhost:3001`
- PostgreSQL database (set `DATABASE_URL`; Neon or local Postgres)
- Full **signer-dmz** (Apache + JWT + go-livepeer) via the repo root `docker-compose.yml` (same image path as production)

## Prerequisites

- Node.js + npm
- Docker + Docker Compose
- A PostgreSQL instance and `DATABASE_URL` connection string

## 1) Install dependencies

```bash
npm install
```

## 2) Configure environment

Create your local env file:

```bash
cp .env.example .env
```

If you also use `.env.local`, remember Next.js precedence: `.env.local` overrides `.env`.
Keep `NEXTAUTH_SECRET` consistent across files (or only set it in one place) to avoid
session cookie decrypt errors.

Minimum required for local startup:
- `NEXTAUTH_SECRET` (set to any long random string)
- `DATABASE_URL` (PostgreSQL connection string; migrations run on `npm run dev` / `npm run build`)
- `SIGNER_INTERNAL_URL` (default works with compose)
- `SIGNER_NETWORK` and `ETH_RPC_URL` (defaults work)

Generate a strong secret with:

```bash
openssl rand -base64 32
```

Optional (only if needed):
- Google/GitHub OAuth vars (for OAuth login)
- Turnkey Wallet Kit public IDs (`NEXT_PUBLIC_ORGANIZATION_ID`, `NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID`) for embedded wallet login

`npm run oidc:seed` in step 3 is only required the first time (or if keys were removed);
see also [## OIDC seed and client registration](#oidc-seed-and-client-registration) below.

## 3) Start the app

Migrations run on `predev` (`npm run db:prepare`). On a new database, create the
OIDC signing key once (before step 4, which needs `GET /api/v1/oidc/jwks`):

```bash
npm run oidc:seed
```

Then start the app:

```bash
npm run dev
```

Open:
- Dashboard: `http://localhost:3001`
- Login: `http://localhost:3001/login`
- Health: `http://localhost:3001/api/v1/health`

## 4) Start the signer (signer-dmz)

The local stack uses the full **signer-dmz** image from `docker/signer-dmz/Dockerfile` (same as
production: Apache, JWT verification, and go-livepeer in one process). The container
must be able to download the OIDC public key at start time, so the app in step 3
must be running *before* the first `docker compose up`. Default DMZ URL:
`http://127.0.0.1:8080` — match `SIGNER_INTERNAL_URL` and `SIGNER_CLI_URL` in `.env`.

If you do not use port `3001` for the app, set `OIDC_ISSUER`, `OIDC_AUDIENCE`, and
`JWKS_URI` in `.env` to match your `NEXTAUTH_URL` and a JWKS URL reachable from the
container (for example `http://host.docker.internal:<port>/api/v1/oidc/jwks`).

```bash
./scripts/build-local-signer.sh
docker compose up -d signer-dmz
```

The build script compiles go-livepeer from `../go-livepeer` via
`lpclearinghouse/scripts/build-remote-signer.sh`, then layers it into the DMZ image.
Re-run it after go-livepeer changes.

Check signer logs (optional):

```bash
docker compose logs -f signer-dmz
```

## 5) Create an admin token (first login)

In another terminal:

```bash
DATABASE_URL='postgresql://...' npm run bootstrap
```

This creates an admin user, ensures the platform default app and the
customer-service OIDC client (`web_customer_service`), and prints a `pmth_...`
bearer token (valid 1 year). On first create (or `--rotate-secret`) it writes
CS client env to `.env.customer-service-oidc` (gitignored, mode 600) — copy
that into customer-service `.env`, do not paste the secret into logs.

Optionally specify an email for the admin user:

```bash
DATABASE_URL='postgresql://...' npm run bootstrap admin@example.com
DATABASE_URL='postgresql://...' npm run bootstrap -- --rotate-secret
```

If an admin already exists, the script issues a new token for the existing admin instead of creating a new user.

**Using the token:**

- **Web login**: Paste the token into the login page at `http://localhost:3001/login`
- **API requests**: Use the `Authorization` header:

```bash
curl -H "Authorization: Bearer pmth_..." http://localhost:3001/api/v1/signers
```

Once logged in, you can issue additional remote-signer tokens from the admin dashboard.

## OIDC seed and client registration

After migrations, initialize OIDC signing keys:

```bash
npm run oidc:seed
```

Then register application clients through the dashboard/API and rotate secrets per app from the credentials endpoint (`/api/v1/apps/{clientId}/credentials`). See [docs/builder-api.md](docs/builder-api.md) for OIDC, Builder, and Usage API integration.

## Common commands

```bash
# Build / start signer (after go-livepeer changes: ./scripts/build-local-signer.sh)
docker compose up -d signer-dmz

# Stop signer
docker compose stop signer-dmz

# Stop and remove signer container
docker compose down

# Run linter
npm run lint
```

## Deployment to Production

### Vercel + Railway/Render

Pymthouse can be deployed to Vercel (for the Next.js app) with the Docker signer on Railway and **OpenMeter on a separate Railway project** (usage / trial credits). See [docs/openmeter-railway.md](docs/openmeter-railway.md).

**Quick Deploy (15 minutes):**
See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for a quick checklist.

**Detailed Guide:**
See [docs/vercel-deployment.md](docs/vercel-deployment.md) for full step-by-step instructions including:
- Deploying the go-livepeer signer to Railway/Render/Fly.io
- Deploying OpenMeter to Railway ([openmeter-railway.md](docs/openmeter-railway.md))
- Deploying the Next.js app to Vercel
- Configuring environment variables
- Setting up PostgreSQL (Neon/Vercel Postgres)
- OAuth callback URLs
- Custom domains

**Files included:**
- `vercel.json` - Vercel configuration
- `docker/signer-dmz/` — go-livepeer signer Dockerfiles, Apache JWT DMZ, `docker-compose.yml`, and `scripts/jwks_to_pem.py` (see [docker/signer-dmz/README.md](docker/signer-dmz/README.md))
- `railway.json` - Railway configuration
- `render.yaml` - Render Blueprint

## Prepaid credit through the M4 clearinghouse

Code: `src/lib/clearinghouse/`. The Stripe webhook only parses and dispatches (`src/lib/stripe/clearinghouse-prepaid-webhook.ts`); pymthouse coordinates, M4 holds the money.

### Authority and cutover

`developer_apps.balance_authority` (`openmeter` default, or `m4`) decides where an app's prepaid balance lives; `getAppBalanceAuthority` is the only accessor. Checkout and off-session auto-top-up pin the answer per payment in Stripe metadata (`pymthouse_credit_authority`, plus `m4_purpose`, `m4_payer_id`, `m4_tenant_id`, `m4_actor_id`, `m4_allocation_id`). The webhook follows the pin: `m4` goes to the saga; absent or `openmeter` goes to the legacy OpenMeter handlers, so payments created before a cutover still settle where they started.

Cutover for one app:

1. Each app has one M4 tenant (a tenant id is its grant id) per Stripe plane, operated by the app's owner (`app_clearinghouse_tenants`; see [docs/adr-app-tenants.md](docs/adr-app-tenants.md)). The app's first top-up on a plane makes it, with a $0 grant, and registers it with the router when `ROUTER_ADMIN_URL` and `ROUTER_ADMIN_TOKEN` are set. To adopt a tenant made elsewhere: `npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <app_…> --live-tenant <tenant> --sandbox-tenant <tenant> --apply`, which binds the planes of that app only. A payment only ever funds its own plane's tenant: an end user's route registration on a plane with no tenant is refused with 409 `tenant_unbound`, and a webhook delivery is recorded `held`.
2. End users need nothing registered: a user with no route on a plane is allotted a $0 allocation (actor `eu_{end_users.id}`) in the app's tenant through the router at their first top-up, and the route is registered as below. Checkout answers 503 `clearinghouse_unavailable` while the router cannot allot (unset, or the tenant not registered with it yet). An app that keeps its own allocations can still register them per Stripe plane, from the app backend with `PUT /api/v1/apps/{clientId}/users/{externalUserId}/clearinghouse-route` (M2M Basic; body `{ "livemode", "actor_id", "allocation_id" }`) or in bulk with `npx tsx scripts/clearinghouse-backfill-routes.ts --client-id <app_…> --file routes.json --apply`. Registration asks M4 that the actor holds the allocation and that it is not revoked, then writes `m4_grant_id` onto the payer's OpenMeter customer. Re-registering replaces the route for payments created afterwards. The response reports `openmeter_grant_metadata: "skipped"` when the payer has no OpenMeter customer yet; registering again later stamps it.
3. Switch: `npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <app_…> --authority m4 --apply`. Owner top-ups need no registration and fund the grant only.

End users of `m4` apps sign with their M4 allocation keys, not through the pymthouse OpenMeter signer gate; that gate and the mint still apply the plain OpenMeter balance check to them, so they are refused there once that balance is zero. For `m4` apps the signer gate and mint never auto-top-up and never extend soft-negative/overage credit (both read OpenMeter balances M4 payments never raise); admin grant routes and on-ramp settlement answer 409 `m4_balance_authority`.

### What a payment funds

A verified, captured USD payment (amount from Stripe `amount_received` / `amount_total`, gross of fees) is recorded in `clearinghouse_prepaid_receipts`, keyed by `(livemode, stripe_account_id, payment_intent_id)` so Checkout and its PaymentIntent share one receipt.

- `end_user_prepaid` (merchant end user): `GET` the actor's allocation, then `POST …/tenants/{t}/grant/top-up` (+$X grant), then `POST …/tenants/{t}/actors/{a}/allocation/top-up` with `expected_allocation_id` (+$X allocation).
- `developer_grant_funding` (owner wallet top-up): grant leg only.

States: `received → grant_applied → completed` (grant-only goes straight to `completed`), plus `retry_due`, `needs_operator` and `held`. Every transition persists `attempts`, `last_error` and `next_attempt_at`.

| Outcome | Receipt | Webhook |
| --- | --- | --- |
| M4 applied | `completed` | 200 |
| M4 5xx / 408 / 429 / 409 in progress / network / missing config | `retry_due` (backoff 1m doubling to 6h) | 500, Stripe redelivers |
| M4 other 4xx, 409 conflict, or a different allocation confirmed | `needs_operator` (logged at error) | 200 |
| Owner tenancy denied, the payment's plane has no tenant, or it is pinned to a tenant the plane is no longer bound to | `held` | 200 `held: true` |
| The app was deleted after the payment was created (a late Checkout, an off-session auto-top-up, a redelivery) | `held`, reason `app_deleted`, no app | 200 `held: true` |
| Object that can never fund M4 (wrong plane/account, amount mismatch, carries `openmeter_invoice_id`, changed replay) | none | 400 |

`needs_operator` and `held` receipts are never retried automatically. Once the cause is fixed, release one back to `retry_due` (due immediately; the next reconcile run replays it with the same refs): `npx tsx scripts/clearinghouse-release-receipt.ts --receipt <live|sbx>:<acct_…|platform>:<pi_…> --operator <who> --reason "<why>" --apply` (or `--pi/--plane/--account`). The operator and reason are prepended to `last_error`, which keeps the earlier error, and logged. Completed and in-flight receipts are refused, and so is a receipt pinned to a tenant its Stripe plane is no longer bound to, or one whose app was deleted (`app_deleted`). Otherwise refund the payment in Stripe.

Deleting an app removes its payment routes and keeps its receipts as payment history, with `app_id` cleared. It is refused with 409 `unsettled_prepaid_payments` while any of the app's receipts has not completed, and with 409 `clearinghouse_tenant_held` while the app holds an M4 tenant: an operator settles its grant first, then unbinds it with `npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <app_…> --live-tenant none --sandbox-tenant none --apply`.

### M4 connection

All calls use the clearinghouse-admin named-tenant routes on the private listener: `M4_PRIVATE_URL` (bare http(s) origin) and `M4_ADMIN_TOKEN`. An app's tenant is registered with the worker that runs its owner's jobs (`src/lib/workers`). Today that is the platform worker, PymtHouse's builder-core work engine serving every owner's tenant: `ROUTER_ADMIN_URL` (its bare http(s) origin), `ROUTER_ADMIN_TOKEN` (its clearinghouse admin key) and `ROUTER_TOKEN_AUDIENCE` (its `LPB_JWT_AUDIENCE`). Without all three there is no platform worker.

#### Router tokens

An app's M2M client gets an access token for a worker from the token endpoint: `grant_type=client_credentials`, `resource=<the worker's audience>` (the platform worker's is `ROUTER_TOKEN_AUDIENCE`), and `external_user_id` for one of its users, or none for the app owner. The token is always the payer's, derived on the server. A user of the app pays from their allocation in the app's tenant, and the app must be `m4`. The owner pays from their builder account: their allocation as a user of the platform default app, the same one whichever of their apps asks, so an owner has one balance; the default app must be `m4`, and the owner's account there, made on first need, must not be suspended. The token's `sub` is the payer's actor (`eu_{end_users.id}`), `tenant_id` the tenant of the payer's app for that app's Stripe plane, and `client_id` the payer's app; it also carries `external_user_id`, `billing_subject_key` and the scopes `discover jobs.run jobs.read costs.read events.read`, as an `at+jwt` with a `jti`, for `ROUTER_TOKEN_TTL_SECONDS` (default 900, at most 3600). The worker is the one that serves the payer's tenant, its app owner's; a resource naming any other worker is 400 `invalid_target`. Checks come before anything is made or allotted: the owner's token needs `sign:job` on the M2M and public clients, as the owner's signer mint does; a user's token needs `sign:mint_user_token` and an active `app_users` row for that id (an empty or unknown id is 400, never the owner); and the payer's app needs a billing configuration, whose plane is used and never assumed live. A payer with no allocation yet is allotted one through the worker first; while there is no worker, or it cannot allot, the endpoint answers 503 `temporarily_unavailable`. A payer's app that is not `m4` is refused with 400 `invalid_target`. The worker is configured with `LPB_JWT_ISSUER` (this issuer), `LPB_JWT_AUDIENCE` (its audience), `LPB_JWT_TENANT_CLAIM=tenant_id` and `LPB_JWT_ATTRIBUTE_CLAIMS=client_id=client_id,external_user_id=external_user_id,billing_subject=billing_subject_key`. The allocation leg needs an M4 build whose allocation top-up accepts `expected_allocation_id` (builder-core `pr-207` or later); an older M4 answers 422 and the receipt lands in `needs_operator` after its grant leg.

An app user's API key (`app_<24hex>_<secret>`, or the bare `pmth_…` key, issued by the app's backend through `POST /api/v1/apps/{clientId}/users/{externalUserId}/keys`, or at onboarding or network registration; the user lists and revokes theirs at `/api/v1/me/keys`) is exchanged for the same token, for that user, with RFC 8693: `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token=<the key>`, `subject_token_type=urn:pymthouse:oauth:token-type:api_key` and `resource=<the worker's audience>`. The key is the credential, so client authentication is optional, but credentials that are sent must be valid (401 `invalid_client`). A key that is unknown, revoked, or whose app user is not active is 400 `invalid_grant`. Every other check, and the token, is the M2M client's for that user (one mint, `mintRouterToken`), and the answer adds `issued_token_type`. A worker uses this to accept the key an OpenAI-compatible client sends (an editor holds one static key); the same exchange with a signer's resource still gives a signer token.

### Operation refs (shared contract with settlement)

```
<kind>:v1:<plane>:<scope>:<id>
kind  ∈ prepaid-grant | prepaid-alloc | owner-grant | invoice-grant
plane ∈ live | sbx
prepaid-*/owner-grant: scope = Stripe connected account id (acct_…) or "platform"; id = PaymentIntent id (pi_…)
invoice-grant: scope = "om"; id = OpenMeter invoice id
If the ref exceeds 200 UTF-8 bytes: <kind>:v1:h:<base64url-no-padding(sha256(utf8(full unhashed ref)))>
```

Components may not contain `:` or control characters. M4's ledger keys commands by (caller tenant, caller actor, operation_ref), and every leg runs as the one admin caller, so each leg has its own kind. Refs come only from the receipt key, so every replay sends the same ref.

### Reconcile

`GET` or `POST /api/internal/clearinghouse/reconcile[?limit=25]` (identical behaviour) with `Authorization: Bearer $CRON_SECRET` leases due receipts (`received`, `grant_applied` or `retry_due` whose `next_attempt_at` has passed; fresh steps get a five-minute grace so the webhook is not raced) with `FOR UPDATE SKIP LOCKED`, replays the saga and returns counts. Schedule it every few minutes from any scheduler, for example:

```bash
curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/internal/clearinghouse/reconcile
```

The response counts what the run did: `leased`, `completed`, `retryDue`, `inProgress`, `failed`, and the two parked outcomes a person has to resolve, `needsOperator` and `held`.

[`clearinghouse-reconcile.yml`](.github/workflows/clearinghouse-reconcile.yml) asks to call it every five minutes on staging and production (GitHub has run it every six to eight hours), and can be run by hand for one target. Each target runs only once it is turned on:

| Target | Repository variable | Repository secret (equals that deployment's `CRON_SECRET`) | Base URL |
|---|---|---|---|
| staging | `CLEARINGHOUSE_RECONCILE_STAGING=true` | `CLEARINGHOUSE_CRON_SECRET_STAGING` | `VERCEL_PREVIEW_URL` |
| production | `CLEARINGHOUSE_RECONCILE_PRODUCTION=true` | `CLEARINGHOUSE_CRON_SECRET_PRODUCTION` | `VERCEL_PRODUCTION_URL` (default `https://pymthouse.com`) |

A run warns when receipts were parked for an operator and fails when a receipt could not be processed. It uses GitHub Actions rather than Vercel Schedules because staging is a Preview deployment that moves between branches, and Vercel keeps schedules per branch with Preview schedules disabled.

The same run then calls `GET` or `POST /api/internal/clearinghouse/migrations` (same bearer), which carries on every move off OpenMeter with a step left: flipped apps, then their users' balances (`docs/adr-app-tenants.md`, "Moving an app"). It answers counts by status per kind, `needsOperator` (every user balance move waiting for a person, whenever it was parked) and `finished` (false when its time budget ran out before the last page). The step warns on `needsOperator` and skips a deployment that does not serve the route yet.

## Troubleshooting

- `Signer is not running` / DMZ **401** on `/api/signer/*`: Apache `iss` must match `getIssuer()` (your **`NEXTAUTH_URL`** + `/api/v1/oidc`). The compose stack passes **`NEXTAUTH_URL`** into the container so the entrypoint can set `OIDC_ISSUER` / `JWKS_URI`; keep it identical to the URL you use for the Next app (`localhost` vs `127.0.0.1` vs a LAN hostname must match). After changing `docker-compose.yml` or `entrypoint.sh`, rebuild: `docker compose up -d --build`.
- App can’t open DB: verify `DATABASE_URL` and that `npm run db:prepare` succeeds.
- OAuth buttons fail: set provider credentials in `.env` or use token login from `npm run bootstrap`.
- Repeating `JWT_SESSION_ERROR` / `JWEDecryptionFailed`:
  - Ensure one stable `NEXTAUTH_SECRET` value (watch `.env.local` overriding `.env`).
  - Clear `localhost` cookies (or open a private window), then sign in again.
