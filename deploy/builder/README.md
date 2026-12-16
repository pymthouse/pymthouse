# builder-core stack on Railway

PymtHouse hosts its own Livepeer payment clearinghouse in the **PymtHouse** Railway project, next
to the existing services. The **platform worker**, a builder-core work engine that serves every app
owner's tenant and is where apps run jobs by default, runs in its own project, **builder-worker**,
and reaches the clearinghouse and signer at their public addresses, as a builder's own worker does.
Settlement runs in its own project, **pymthouse-settlement**. This directory holds the images. The files started as
copies of the `deploy/railway` stack in the builder-core deployments repository.

| Railway service | Built from | Role | Public address (production; preview uses the `-test` names) |
|---|---|---|---|
| `batteries` | `batteries/` (clearinghouse-batteries v0.0.3) | Grants, allocations, the signer's authorize webhook and its Kafka | none |
| `signer` | `signer/` (livepeer/node's token-pricing fork, `eliteprox/node` `6fead6ac2dcbdf701610b5e44a39c2493620943c` on v1.0.13, and external-signer) | Remote signer. It signs with the Turnkey wallet account. | `signer.pymthouse.com` (port 8937) |
| `discovery` | `discovery-aggregator/` | livepeer/node's `livepeer-discovery` aggregator (v1.0.13, `7fafb26`): merges its sources' inventories for the clearinghouse and the signer. | none |
| `discovery-chain` | `discovery-chain/` | livepeer-onchain-discovery (`75a71b5`) over the Arbitrum AI service registry: the chain source the aggregator polls. | public Railway domain (no custom domain); the aggregator reads it there on port 8939 |
| `clearinghouse` | builder-core, `LPB_ROLE=clearinghouse` | M4 clearinghouse: tenants, grants, allocations. Public listener on 8080, private admin listener on 8081. | `clearing.pymthouse.com` (8080), `clearing-admin.pymthouse.com` (8081, admin key required) |
| `worker` (project builder-worker) | builder-core, `LPB_ROLE=work` | The platform worker: job execution for every owner's tenant (served tenants, D89) | `router.pymthouse.com`, `router-test.pymthouse.com` in preview (8080) |
| `clearinghouse-postgres`, and `Postgres` in builder-worker | Railway Postgres | One database per engine, in its engine's project | none |
| `settlement-producer`, `settlement-worker`, `settlement-kafka`, `settlement-redis` | the [settlement](https://github.com/pymthouse/settlement) repository, deployed from there (preview in this project, production in pymthouse-settlement) | Stripe and OpenMeter webhooks in, invoice settlement and M4 grant refills out (`SETTLEMENT_PAYMENT_BRIDGE=m4`) | `settlement.pymthouse.com` (the producer; `settlement-staging.pymthouse.com` in preview) |

Builders can also run their own work engine against the hosted clearinghouse. PymtHouse's identity,
payments and clearing are the same whichever worker runs an app's jobs.

## Deploy

```bash
bash scripts/railway-deploy-builder.sh <service> <preview|production>
```

- `batteries`, `signer`, `discovery` and `discovery-chain` upload this repository.
- `clearinghouse` and `worker` check out `builderCore.repo` at `builderCore.ref` from
  `config/railway/stack.json`, and add `deploy/builder/engine`. Set `BUILDER_CORE_REF` to deploy
  another ref.
- Deploy in this order: batteries, signer, discovery-chain, discovery, clearinghouse, worker. The
  worker needs its home tenant's credentials first (see below). In builder-worker, preview's
  database is `Postgres-SwSo`.
- A service's first instance in an environment does not take its build settings from the uploaded
  `railway.json`. Set them on the instance first, as preview has them:
  - the Dockerfile path, `deploy/builder/<service>/Dockerfile` (`deploy/builder/engine/Dockerfile` for
    `clearinghouse` and `worker`);
  - the health check, `/readyz` (`/discovery` for the `discovery` aggregator, which serves no
    `/healthz` or `/readyz`; `/livez` for `clearinghouse` and `worker`);
  - for `clearinghouse` and `worker`, the pre-deploy command
    `python3 -u /usr/local/bin/entrypoint.py migrate`.

  Without them Railway builds the repository root as a Node app, which fails.

## Variables

Services refer to each other's variables, so each token is set once on `batteries`.

| Service | Variables |
|---|---|
| `batteries` | `OPERATOR_TOKEN`, `ENGINE_TOKEN`, `WEBHOOK_TOKEN`, `KAFKA_READER_TOKEN`, `KAFKA_PRODUCER_TOKEN` (64 lowercase hex each), `PORT=8081` |
| `signer` | `SIGNER_DISCOVERY_URL=http://discovery.railway.internal:8939` and `SIGNER_DISCOVERY_GRANTS=fc00::/7,10.0.0.0/8` (serves `GET /discover-orchestrators` for SDK clients), `BATTERIES_PRIVATE_HOST=batteries.railway.internal`, `WEBHOOK_TOKEN` and `KAFKA_PRODUCER_TOKEN` (references to `batteries`), `SIGNER_RPC_URL`, `TURNKEY_ORG_ID`, `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `SIGNER_ETH_ADDR` (the wallet account to sign with, required with Turnkey), optional `TURNKEY_API_HOST` and `SIGNER_FUNDING_TOKEN`, `PORT=8937`. Optional, all three or none: `SIGNER_MAX_INPUT_TOKEN_PRICE` and `SIGNER_MAX_OUTPUT_TOKEN_PRICE` (USD per million tokens) and `SIGNER_MAX_TOKEN_PAYMENT` (USD per signed payment), the ceilings of a token-priced payment; without them the signer refuses token payments |
| `discovery` | `LIVEPEER_DISCOVERY_NODES` (base URLs, comma-separated — the aggregator appends `/discovery` to each — the chain service's public URL and the public aggregates, e.g. `https://discovery-chain-<env>…up.railway.app,https://controlcenter-api.livepeer.live`), `PORT=8939` |
| `discovery-chain` | `LIVEPEER_ONCHAIN_DISCOVERY_RPC_URL` (a provider URL, often carrying a key: a sealed variable), `PORT=8939`. The image sets `LIVEPEER_ONCHAIN_DISCOVERY_REFRESH_INTERVAL=30s` (probe cadence) and `LIVEPEER_ONCHAIN_DISCOVERY_DIRECTORY_INTERVAL=5m` (chain directory reload; the upstream default is 1h, which would hide a new registration for up to an hour) |

The chain service's health check is `/readyz` with a 300-second timeout: the service becomes ready
only after its first complete probe round over every registered orchestrator, and most of those
time out, so a 120-second window is not enough.
| `clearinghouse` | `LPB_ROLE=clearinghouse`, `LPB_ENGINE_ID=pymthouse-clearinghouse`, `LPB_HTTP_PORT=8080`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_HTTP_PRIVATE_HOST=::` (the default is loopback, which the admin domain and settlement cannot reach), `LPB_BATTERIES_URL`, `LPB_BATTERIES_TOKEN` (references `ENGINE_TOKEN`), `LPB_BATTERIES_GRANTS_TOKEN` (references `OPERATOR_TOKEN`), `LPB_DATABASE_URL` (references `clearinghouse-postgres`), `LPB_DISCOVERY_URL`, `LPB_SIGNER_URL`. The image sets `LPB_AUTO_MIGRATE=false` and `LPB_HTTP_HOST=0.0.0.0` |
| `worker` | `LPB_ROLE=work`, `LPB_ENGINE_ID` (its own; it namespaces the engine's idempotency keys), `PORT=8080`, `LPB_AUTH=jwt,api_keys` (PymtHouse router tokens for jobs; an API key for PymtHouse's admin calls), `LPB_JWT_ISSUER` (PymtHouse's issuer), `LPB_JWT_AUDIENCE` (pymthouse's `ROUTER_TOKEN_AUDIENCE`), `LPB_JWT_TENANT_CLAIM=tenant_id` (not `LPB_JWT_TENANT_ID`: each token names its owner's tenant), `LPB_JWT_ATTRIBUTE_CLAIMS` (below), `LPB_CLEARINGHOUSE_URL=https://clearing.pymthouse.com`, `LPB_SIGNER_URL=https://signer.pymthouse.com`, no `LPB_DISCOVERY_URL` (it reads the clearinghouse's runner list), `LPB_CLEARINGHOUSE_TOKEN` and `LPB_CLEARINGHOUSE_TENANT_ID` (its home tenant, from onboarding), `LPB_SECRET_KEY` (it encrypts every served user's allocation key: keep a copy), `LPB_DATABASE_URL` (references its `Postgres`). The image sets `LPB_AUTO_MIGRATE=false` and `LPB_HTTP_HOST=0.0.0.0` |
| `settlement-producer` | `SETTLEMENT_HTTP_ADDR`, `SETTLEMENT_KAFKA_BROKERS` and `SETTLEMENT_KAFKA_REQUIRED_ACKS` (`settlement-kafka`), `SETTLEMENT_STRIPE_SECRET_KEY`, `SETTLEMENT_STRIPE_SANDBOX_WEBHOOK_SECRETS`, `SETTLEMENT_OPENMETER_WEBHOOK_SECRETS`, `SETTLEMENT_COLLECT_REQUEST_SECRETS` |
| `settlement-worker` | `SETTLEMENT_KAFKA_BROKERS`, `SETTLEMENT_KAFKA_REQUIRED_ACKS`, `SETTLEMENT_START_OFFSET`, `SETTLEMENT_REDIS_URL` (`settlement-redis`), `SETTLEMENT_STRIPE_SECRET_KEY` and `SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY` (the sandbox key on preview), `SETTLEMENT_STRIPE_CHARGE_MODEL`, `SETTLEMENT_APPLICATION_FEE_BPS`, `SETTLEMENT_OPENMETER_URL`, `SETTLEMENT_OPENMETER_API_KEY`, the `SETTLEMENT_OPENMETER_*_STATUSES` lists, `SETTLEMENT_ON_RETRY_EXHAUSTED`, `SETTLEMENT_METRICS_ADDR`, `SETTLEMENT_ADMIN_TOKEN`, `SETTLEMENT_PAYMENT_BRIDGE=m4`, `M4_PRIVATE_URL` (`http://clearinghouse.railway.internal:8081` in preview; `https://clearing-admin.pymthouse.com` in production, which runs in another project), `M4_ADMIN_TOKEN` (the clearinghouse admin key) |

**Job events to OpenMeter.** A work engine built from a builder-core ref that has job events
(`pymthouse/livepeer-builder-core` `feat/usage-events`, not yet in `builderCore.ref`) sends a
`livepeer.job.delivered` and a `livepeer.job.cost` CloudEvent per job, and a cost correction's difference
as another `livepeer.job.cost`. On the work engine:

| Variable | Value |
|---|---|
| `LPB_USAGE_EVENTS_URL` | OpenMeter's ingest route, e.g. `http://openmeter.railway.internal:8888/api/v1/events` for the self-hosted stack |
| `LPB_USAGE_EVENTS_TOKEN` | An OpenMeter key that can only ingest (unset for the self-hosted stack, which takes no key) |
| `LPB_USAGE_EVENTS_SUBJECT_ATTRIBUTE` | `billing_subject`: each event's subject is the payer's OpenMeter customer |
| `LPB_JWT_ATTRIBUTE_CLAIMS` | `client_id=client_id,external_user_id=external_user_id,billing_subject=billing_subject_key`, with `LPB_AUTH` including `jwt` and PymtHouse's issuer as `LPB_JWT_ISSUER`. PymtHouse tokens carry `client_id` (the app's public client) and `external_user_id` as claims, and no `azp`. Signer tokens leave out `billing_subject_key` for an owner or an Explorer, so the router's tokens must carry it for every payer, the owner's bare id included, or those events take the token's `sub` as their subject |

The meters that read these events are `livepeer_job_deliveries`, `livepeer_job_delivered_ms`,
`livepeer_job_wholesale_usd`, `livepeer_job_network_eth`, and the token-priced jobs' `livepeer_job_input_tokens`
and `livepeer_job_output_tokens` (from the delivered event's `$.usage`), defined once in
`src/lib/openmeter/job-event-meters.ts` (the Konnect catalog bootstrap and both
`docker/openmeter/config*.yaml` take them from there). They were tried against the self-hosted
OpenMeter (v1.0.0-beta.232); Konnect's ingest route has not been tried with them yet.

**PymtHouse API keys on the worker.** OpenAI-compatible clients (Cursor, opencode) hold one static key, and
the worker takes JWTs only. So the entrypoint supplies the engine an authenticator
(`engine/pymthouse_engine/api_key_exchange.py`) that exchanges an app user's PymtHouse API key
(`app_…` or `pmth_…`) for the router token it stands for, at PymtHouse's token endpoint (RFC 8693, with the
worker's `LPB_JWT_AUDIENCE` as the resource), and verifies that token with the engine's own JWT
authenticator. The user's jobs then carry the same actor, tenant and attributes as with a router token.
`lpk_` keys and JWTs are unchanged.

| Variable | Value |
|---|---|
| `PYMTHOUSE_TOKEN_URL` | PymtHouse's token endpoint, `https://pymthouse.com/api/v1/oidc/token` (`https://staging.pymthouse.com/…` in preview). Unset: the worker takes no PymtHouse API key. Work role only, with `LPB_AUTH` including `jwt` |
| `PYMTHOUSE_KEY_CACHE_S` | How long an exchanged token is reused, 1 to 900 seconds (default 300), never past 30 s before it expires. It bounds how long a revoked key still works |

A refusal is kept for 30 s. A failure to reach PymtHouse answers 503 and is not kept. The parts are tested
against `builderCore.ref` by `.github/workflows/engine-parts.yml`
(`cd deploy/builder/engine && pytest`, with builder-core installed).

**OpenAI routes on the worker.** With `LPB_OPENAI_MODELS` set, the worker serves `GET /v1/models`,
`POST /v1/chat/completions` and `POST /v1/completions`, each request a paid job on the app its model names.
Replies stream as they arrive and keep tool calls. Unset, those routes do not exist (404).

For Qwen4 in Cursor, add `Qwen4-35B-A3B-low`, `Qwen4-35B-A3B-high`, `Qwen4-35B-A3B-xhigh`, and
`Qwen4-35B-A3B-off` as custom models. The worker lists these IDs when the base Qwen4 model has an available runner.
Each suffix fixes the chat reasoning profile for the entire tool exchange. The unsuffixed model defaults to
High and accepts an explicit effort. All profiles enable thinking except the explicit Off alias.

| Variable | Value |
|---|---|
| `LPB_OPENAI_MODELS` | `model=app` pairs separated by commas, the model being the name the runner serves: `Qwen4-35B-A3B=blueclaw/chat/qwen4-35b-a3b` in both environments. Not a secret. `LPB_OPENAI_APP` (one app for every model) is the alternative; set one, not both |

**Signer key.** With `TURNKEY_ORG_ID` set, the container runs two processes:
[external-signer](https://github.com/livepeer/external-signer), which has the Turnkey credentials, and
`livepeer-signer`, which asks it for signatures on `127.0.0.1:8550`.
- At each start, external-signer exports the `SIGNER_ETH_ADDR` account into its own memory and signs
  tickets with it. No keystore is written. Anyone who controls the container can still take the key.
- TicketBroker funding transactions are signed inside Turnkey, so they appear in its activity log.
- The account must already exist in the Turnkey organization. The image does not create wallets. Create
  one in the Turnkey dashboard or with `docker/signer-dmz/turnkey-bootstrap`. `TURNKEY_WALLET_NAME` is
  no longer read.
- The Turnkey API user needs permission to export that account and to sign `fundDepositAndReserve`
  transactions ([example policies](https://github.com/livepeer/external-signer/blob/main/docs/turnkey.md)).
- If either process stops, the container exits and Railway restarts it.
- Without `TURNKEY_ORG_ID`, the signer takes `SIGNER_ACCOUNT`, `SIGNER_KEYSTORE_JSON` and
  `SIGNER_KEYSTORE_PASSWORD` instead.
- There is no default account or RPC URL.

**First start of a clearinghouse.**
1. Issue the admin key once, inside the container. Run `lpb bootstrap-admin` with
   `LPB_DATABASE_URL` rewritten the way `engine/entrypoint.py` does.
2. The admin key is pymthouse's and settlement's `M4_ADMIN_TOKEN`. PymtHouse creates each owner's
   tenant on the private listener itself.

**First start of the platform worker.**
1. Onboard its home tenant on the clearinghouse's private listener:
   `POST :8081/v1/clearinghouse/tenants`. Set the returned tenant id and `admin_key.token` on `worker`
   as `LPB_CLEARINGHOUSE_TENANT_ID` and `LPB_CLEARINGHOUSE_TOKEN`, then deploy it.
2. Issue its admin key once, inside the container, with `lpb bootstrap-admin`.
3. On pymthouse, set `ROUTER_ADMIN_URL` (the worker's public origin), `ROUTER_ADMIN_TOKEN` (that admin
   key) and `ROUTER_TOKEN_AUDIENCE` (the worker's `LPB_JWT_AUDIENCE`). PymtHouse then registers each
   owner's tenant with the worker (`PUT /v1/served-tenants/{tenant}`) the next time it needs it.

## Discovery

Two discovery services, on the clearinghouse side: the `discovery` aggregator and its
`discovery-chain` source.

- The aggregator runs livepeer/node's `livepeer-discovery` (v1.0.13, `7fafb26`), which polls the
  base URLs of `LIVEPEER_DISCOVERY_NODES` and serves the merged inventory: the chain source's
  registrations plus the public aggregates (today `https://controlcenter-api.livepeer.live`,
  ~4,400 runners). v1.0.13 raises the source read cap to 3 MiB, which that inventory needs. It
  serves no `/healthz` or `/readyz`, so its health check is `/discovery`. Its sources are base
  URLs — it appends `/discovery` to each — and a Railway variable, not baked into the image.
- `discovery-chain` runs livepeer-onchain-discovery (`75a71b5`) over the Arbitrum AI service
  registry. It reloads the chain directory every 5 minutes (the image's
  `LIVEPEER_ONCHAIN_DISCOVERY_DIRECTORY_INTERVAL`; the upstream default is 1h) and carries no
  static orchestrator list. The aggregator
  reaches it over its public Railway domain on port 8939, so no destination grant is needed. The
  RPC URL stays a sealed variable on that service; the process exits before listening when it is
  empty, and never prints it.
- **builder-core** reads runners from one address, `LPB_DISCOVERY_URL`, in livepeer/node's
  `/discovery` format.
  - The clearinghouse points it at the private `discovery` service.
  - A work engine leaves it unset. It then defaults to the clearinghouse's runner list,
    `{LPB_CLEARINGHOUSE_URL}/v1/clearinghouse/discovery`, read with its tenant key.
  - builder-core never calls the signer's `/discover-orchestrators`.
- **The signer** answers `GET /discover-orchestrators` only when it is configured with sources.
  - PymtHouse SDK clients (`livepeer_gateway.discover_orchestrators` with a signer URL) use that
    route, so the signer polls the same discovery service.
- **Workers**, the platform worker and builders' own, need no discovery service. Every runner
  list comes from one place, and a worker sees the runners the clearinghouse will pay for.

