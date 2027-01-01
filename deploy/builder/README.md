# builder-core stack on Railway

PymtHouse hosts its own Livepeer payment clearinghouse in the **PymtHouse** Railway project, next
to the existing services. The **platform worker**, the inference gateway over a builder-core work
engine that serves every app owner's tenant and is where apps run jobs by default
([V1 and V2 routes](#the-worker-as-a-gateway-v1-and-v2-routes)), runs in its own project, **builder-worker**,
and reaches the clearinghouse and signer at their public addresses, as a builder's own worker does.
Settlement runs in its own project, **pymthouse-settlement**. This directory holds the images. The files started as
copies of the `deploy/railway` stack in the builder-core deployments repository.

| Railway service | Built from | Role | Public address (production; preview uses the `-test` names) |
|---|---|---|---|
| `batteries` | `batteries/` (clearinghouse-batteries v0.0.3) | Grants, allocations, the signer's authorize webhook and its Kafka | none |
| `signer` | `signer/` (livepeer/node's token-pricing fork, `eliteprox/node` `2848483102dfb28907dcefcde3138f2cb1d5bad3` on v1.0.13) | Remote signer. Its key comes from the Turnkey wallet. | `signer.pymthouse.com` (port 8937) |
| `discovery` | `discovery-aggregator/` | livepeer/node's `livepeer-discovery` aggregator (v1.0.13, `7fafb26`): merges its sources' inventories for the clearinghouse and the signer. | none |
| `discovery-chain` | `discovery-chain/` | livepeer-onchain-discovery (`75a71b5`) over the Arbitrum AI service registry: the chain source the aggregator polls. | public Railway domain (no custom domain); the aggregator reads it there on port 8939 |
| `clearinghouse` | builder-core, `LPB_ROLE=clearinghouse` | M4 clearinghouse: tenants, grants, allocations. Public listener on 8080, private admin listener on 8081. | `clearing.pymthouse.com` (8080), `clearing-admin.pymthouse.com` (8081, admin key required) |
| `worker` (project builder-worker) | `gateway/` (the inference gateway at `inferenceGateway.ref`, with builder-core embedded, `LPB_ROLE=work`) | The platform worker: job execution for every owner's tenant (served tenants, D89). V1 routes at the root, the engine's own routes as V2 under `/v2` | `router.pymthouse.com`, `router-test.pymthouse.com` in preview (8080) |
| `clearinghouse-postgres`, and `Postgres` in builder-worker | Railway Postgres | One database per engine, in its engine's project | none |
| `settlement-producer`, `settlement-worker`, `settlement-kafka`, `settlement-redis` | the [settlement](https://github.com/pymthouse/settlement) repository, deployed from there (preview in this project, production in pymthouse-settlement) | Stripe and OpenMeter webhooks in, invoice settlement and M4 grant refills out (`SETTLEMENT_PAYMENT_BRIDGE=m4`) | `settlement.pymthouse.com` (the producer; `settlement-staging.pymthouse.com` in preview) |

Builders can also run their own work engine against the hosted clearinghouse. PymtHouse's identity,
payments and clearing are the same whichever worker runs an app's jobs.

## Deploy

```bash
bash scripts/railway-deploy-builder.sh <service> <preview|production>
```

- `batteries`, `signer`, `discovery` and `discovery-chain` upload this repository.
- `clearinghouse` checks out `builderCore.repo` at `builderCore.ref` from
  `config/railway/stack.json`, and adds `deploy/builder/engine`. Set `BUILDER_CORE_REF` to deploy
  another ref.
- `worker` checks out `inferenceGateway.repo` at `inferenceGateway.ref`, and adds
  `deploy/builder/gateway` and the engine parts (`engine/pymthouse_engine`) under `pymthouse/`. Set
  `INFERENCE_GATEWAY_REF` to deploy another ref. Its builder-core is the commit the gateway's
  `uv.lock` names; the deploy stops unless that is `builderCore.ref`, so the clearinghouse and the
  worker always run one engine.
- Deploy in this order: batteries, signer, discovery-chain, discovery, clearinghouse, worker. The
  worker needs its home tenant's credentials first (see below). In builder-worker, preview's
  database is `Postgres-SwSo`.
- A service's first instance in an environment does not take its build settings from the uploaded
  `railway.json`. Set them on the instance first, as preview has them:
  - the Dockerfile path, `deploy/builder/<service>/Dockerfile` (`deploy/builder/engine/Dockerfile` for
    `clearinghouse`, `pymthouse/Dockerfile` for `worker`);
  - the health check, `/readyz` (`/discovery` for the `discovery` aggregator, which serves no
    `/healthz` or `/readyz`; `/livez` for `clearinghouse`; `/healthz` for `worker`);
  - for `clearinghouse`, the pre-deploy command `python3 -u /usr/local/bin/entrypoint.py migrate`;
    for `worker`, `python -u /usr/local/bin/entrypoint.py migrate`.

  Without them Railway builds the repository root as a Node app, which fails.

## Variables

Services refer to each other's variables, so each token is set once on `batteries`.

| Service | Variables |
|---|---|
| `batteries` | `OPERATOR_TOKEN`, `ENGINE_TOKEN`, `WEBHOOK_TOKEN`, `KAFKA_READER_TOKEN`, `KAFKA_PRODUCER_TOKEN` (64 lowercase hex each), `PORT=8081` |
| `signer` | `SIGNER_DISCOVERY_URL=http://discovery.railway.internal:8939` and `SIGNER_DISCOVERY_GRANTS=fc00::/7,10.0.0.0/8` (serves `GET /discover-orchestrators` for SDK clients), `BATTERIES_PRIVATE_HOST=batteries.railway.internal`, `WEBHOOK_TOKEN` and `KAFKA_PRODUCER_TOKEN` (references to `batteries`), `SIGNER_RPC_URL`, `TURNKEY_ORG_ID`, `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_WALLET_NAME`, optional `TURNKEY_API_HOST` and `SIGNER_ETH_ADDR`, `PORT=8937`. Optional, all three or none: `SIGNER_MAX_INPUT_TOKEN_PRICE` and `SIGNER_MAX_OUTPUT_TOKEN_PRICE` (USD per million tokens) and `SIGNER_MAX_TOKEN_PAYMENT` (USD per signed payment), the ceilings of a token-priced payment; without them the signer refuses token payments. Optional: `SIGNER_NETWORK` (default `arbitrum-one-mainnet`); another network also takes `SIGNER_CHAIN_ID` and `SIGNER_CONTROLLER_ADDRESS`. `SIGNER_WEI_PER_USD` fixes the units per USD and is refused unless `SIGNER_MAX_TICKET_EV` and `SIGNER_MAX_BATCH_EV` are set with it, since their defaults are wei of ETH |
| `discovery` | `LIVEPEER_DISCOVERY_NODES` (base URLs, comma-separated — the aggregator appends `/discovery` to each — the chain service's public URL and the public aggregates, e.g. `https://discovery-chain-<env>…up.railway.app,https://controlcenter-api.livepeer.live`), `PORT=8939` |
| `discovery-chain` | `LIVEPEER_ONCHAIN_DISCOVERY_RPC_URL` (a provider URL, often carrying a key: a sealed variable), `PORT=8939`. The image sets `LIVEPEER_ONCHAIN_DISCOVERY_REFRESH_INTERVAL=30s` (probe cadence) and `LIVEPEER_ONCHAIN_DISCOVERY_DIRECTORY_INTERVAL=5m` (chain directory reload; the upstream default is 1h, which would hide a new registration for up to an hour) |

The chain service's health check is `/readyz` with a 300-second timeout: the service becomes ready
only after its first complete probe round over every registered orchestrator, and most of those
time out, so a 120-second window is not enough.
| `clearinghouse` | `LPB_ROLE=clearinghouse`, `LPB_ENGINE_ID=pymthouse-clearinghouse`, `LPB_HTTP_PORT=8080`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_HTTP_PRIVATE_HOST=::` (the default is loopback, which the admin domain and settlement cannot reach), `LPB_BATTERIES_URL`, `LPB_BATTERIES_TOKEN` (references `ENGINE_TOKEN`), `LPB_BATTERIES_GRANTS_TOKEN` (references `OPERATOR_TOKEN`), `LPB_DATABASE_URL` (references `clearinghouse-postgres`), `LPB_DISCOVERY_URL`, `LPB_SIGNER_URL`. The image sets `LPB_AUTO_MIGRATE=false` and `LPB_HTTP_HOST=0.0.0.0` |
| `worker` | `LPB_ROLE=work`, `LPB_ENGINE_ID` (its own; it namespaces the engine's idempotency keys), `PORT=8080`, `LPB_AUTH=jwt,api_keys` (PymtHouse router tokens for jobs; an API key for PymtHouse's admin calls), `LPB_JWT_ISSUER` (PymtHouse's issuer), `LPB_JWT_AUDIENCE` (pymthouse's `ROUTER_TOKEN_AUDIENCE`), `LPB_JWT_TENANT_CLAIM=tenant_id` (not `LPB_JWT_TENANT_ID`: each token names its owner's tenant), `LPB_JWT_ATTRIBUTE_CLAIMS` (below), `LPB_CLEARINGHOUSE_URL=https://clearing.pymthouse.com`, `LPB_SIGNER_URL=https://signer.pymthouse.com`, no `LPB_DISCOVERY_URL` (it reads the clearinghouse's runner list), `LPB_CLEARINGHOUSE_TOKEN` and `LPB_CLEARINGHOUSE_TENANT_ID` (its home tenant, from onboarding), `LPB_SECRET_KEY` (it encrypts every served user's allocation key: keep a copy), `LPB_DATABASE_URL` (references its `Postgres`). The image sets `LPB_AUTO_MIGRATE=false` and the gateway's mode (`GATEWAY_BACKEND=livepeer`, `GATEWAY_AUTH=engine`, `GATEWAY_ALLOCATION_MODE=per_actor`, `GATEWAY_CATALOG_FILE`, `GATEWAY_ENGINE_ROUTES_PREFIX=/v2`, `GATEWAY_ENGINE_ROUTES_FALLBACK=true`); it listens on `PORT`, and `LPB_HTTP_*` and `LPB_MCP` configure nothing. Set `GATEWAY_APPROVED_ORCHESTRATORS` to hold V1 to named orchestrators |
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
`lpk_` keys and JWTs are unchanged. The gateway's own routes admit the same credentials, through the same
authenticators, so an API key works on V1 and V2 alike.

| Variable | Value |
|---|---|
| `PYMTHOUSE_TOKEN_URL` | PymtHouse's token endpoint, `https://pymthouse.com/api/v1/oidc/token` (`https://staging.pymthouse.com/…` in preview). Unset: the worker takes no PymtHouse API key. Work role only, with `LPB_AUTH` including `jwt` |
| `PYMTHOUSE_KEY_CACHE_S` | How long an exchanged token is reused, 1 to 900 seconds (default 300), never past 30 s before it expires. It bounds how long a revoked key still works |

A refusal is kept for 30 s. A failure to reach PymtHouse answers 503 and is not kept. The parts are tested
against `builderCore.ref` and `inferenceGateway.ref` by `.github/workflows/engine-parts.yml`
(`cd deploy/builder/engine && pytest`, with builder-core and the gateway installed).

**The engine's OpenAI routes on the worker (V2).** With `LPB_OPENAI_MODELS` set, the engine serves
`GET /v2/v1/models`, `POST /v2/v1/chat/completions` and `POST /v2/v1/completions`, each request a paid job
on the app its model names. Replies stream as they arrive and keep tool calls. Unset, those routes do not
exist (404). The gateway's own OpenAI and Anthropic routes are V1, at the root; see
[V1 and V2 routes](#the-worker-as-a-gateway-v1-and-v2-routes).

For Qwen4 in Cursor, add `Qwen4-35B-A3B-low`, `Qwen4-35B-A3B-high`, `Qwen4-35B-A3B-xhigh`, and
`Qwen4-35B-A3B-off` as custom models. Each suffix fixes the chat reasoning profile for the entire tool
exchange. The unsuffixed model defaults to High and accepts an explicit effort. All profiles enable thinking
except the explicit Off alias. The five IDs run on V1 and V2. V2's model list (`/v2/v1/models`) names all
five when the base model has an available runner; V1's (`/v1/models`) names the catalog's model only.

| Variable | Value |
|---|---|
| `LPB_OPENAI_MODELS` | `model=app` pairs separated by commas, the model being the name the runner serves: `Qwen4-35B-A3B=blueclaw/chat/qwen4-35b-a3b-tokens` in both environments, the token-priced app on the forked orchestrator. Not a secret. `LPB_OPENAI_APP` (one app for every model) is the alternative; set one, not both |

**Signer key.** The signer keeps PymtHouse's Turnkey automation.
- At each start, `signer-turnkey-bootstrap` exports the wallet account into a keystore under
  `/run/signer-key`, never the volume. The keystore is encrypted with a password made for that start.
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
3. On pymthouse, set `ROUTER_ADMIN_URL` (where the worker serves its engine's routes:
   `https://router.pymthouse.com/v2`; the bare origin also works while the image answers engine paths
   at the root), `ROUTER_ADMIN_TOKEN` (that admin key) and `ROUTER_TOKEN_AUDIENCE` (the worker's
   `LPB_JWT_AUDIENCE`, the bare origin). PymtHouse then registers each owner's tenant with the worker
   (`PUT {ROUTER_ADMIN_URL}/v1/served-tenants/{tenant}`) the next time it needs it.

## The worker as a gateway: V1 and V2 routes

The worker is one process: the [inference gateway](https://github.com/NE-Build-Track/inference-gateway)
with the builder-core engine inside it (`gateway/`, `engine/pymthouse_engine/gateway.py`). It serves two
generations of routes over that one engine, its one database and its one set of allocation keys.

| | V1 | V2 |
|---|---|---|
| Routes | The gateway's, at the root: `GET /v1/models` and `POST /v1/chat/completions`, plus `/v1/responses` when a V1 runner declares it (`RUNNER_ENDPOINTS` on the V1 orchestrator; chat completions alone by default). `/v1/messages` needs a runner that declares Anthropic Messages, which the V1 orchestrator does not offer | The engine's own, under `/v2`: `/v2/v1/jobs`, `/v2/v1/chat/completions`, `/v2/v1/completions`, `/v2/v1/models`, `/v2/v1/served-tenants`, and the rest of its API |
| Models and apps | The gateway's catalog, `gateway/catalog.json`: `Qwen4-35B-A3B` on `blueclaw/chat/qwen4-35b-a3b`, runner version `v1` | `LPB_OPENAI_MODELS`: `Qwen4-35B-A3B` on `blueclaw/chat/qwen4-35b-a3b-tokens`; a job on `/v2/v1/jobs` names any app |
| Orchestrator | Stock livepeer/node (`orchestrator-v1/`) | The token-pricing fork |
| Price | By the second, for each request. Any stock signer or gateway can pay it | By the token, metered by the engine (D88) |
| Runner selection | The gateway's: the catalog's app, the pinned runner version, the runner's declared model and endpoint, and `GATEWAY_APPROVED_ORCHESTRATORS` when set | The engine's own |

Both generations share the following.

- **Credentials.** PymtHouse router tokens (RFC 9068 `at+jwt`, audience per RFC 8707) and PymtHouse API
  keys exchanged for one (RFC 8693), checked by the engine's authenticators. A missing or rejected
  credential is 401 with a `WWW-Authenticate: Bearer` challenge (RFC 6750); a verifier that cannot read
  its keys is 503. Anthropic clients may send the same credential as `x-api-key` on V1.
- **Payment.** Each job runs as the caller's own engine actor and is paid from that actor's
  allocation, which PymtHouse allots when it mints the token. The gateway allots nobody. A caller
  without an allocation gets 429 `insufficient_quota` on V1 and the engine's `not_provisioned` on V2.
- **Billing.** The engine sends the same job events for both (`livepeer.job.delivered`,
  `livepeer.job.cost`), with the caller's `client_id` and `external_user_id`. The `app` dimension
  tells V1 from V2. The gateway keeps no ledger of its own.

### Design decisions

- **One engine, not two.** A clearinghouse hands a payer's allocation key to one engine, once. Two
  workers would give every payer two balances, so V1 and V2 share a process.
- **Separate app names, not a second discovery service.** A stock orchestrator and the fork cannot
  advertise two prices for one app, and a gateway rule and an engine rule must not both select one
  app's runners. Each generation has its own app; the runner's `version` (`v1`, `v2`) is a visible
  descriptor, and V1 pins it.
- **V1 is priced by time.** A stock signer sizes a payment by elapsed seconds, never by tokens, so a
  price any stock payer can pay is a rate per second. The V1 orchestrator derives it from the measured
  tokens per second and the token price (`orchestrator-v1/README.md`). A request pays a ten-second
  minimum, the stock signer's opening payment.
- **The profiles sit in front of both.** The Qwen reasoning profiles rewrite a request before either
  generation reads it (`qwen_profiles.py`), so one model ID means one thing on both.
- **Engine paths at the root, for now.** `GATEWAY_ENGINE_ROUTES_FALLBACK=true` answers an engine path
  the gateway does not define at its old address (`/v1/jobs`, `/v1/served-tenants`, `/v1/completions`,
  `/livez`). A path both define is the gateway's: `/v1/chat/completions` and `/v1/models` at the root
  are V1 from the first deploy.

### What changes for a client at cutover

- `POST /v1/chat/completions` at the root becomes V1: the same model IDs and credentials, a job on the
  stock orchestrator, priced by the second. A client that wants the token price calls
  `/v2/v1/chat/completions`.
- `GET /v1/models` at the root lists `Qwen4-35B-A3B` only. The four profile IDs still run.
- Every other engine path keeps working at the root until the fallback is turned off.

### Known limits

- The engine sends a job's delivered event from the job as stored at that moment. The gateway reports
  V1's measured tokens right after the reply ends, so an event can leave without token counts. V1 is
  billed by its cost event, which is unaffected; its token counts are for display. The fix belongs in
  builder-core.
- The engine's MCP endpoint (`LPB_MCP`) is not served under `/v2`. If the worker sets it today, MCP
  stops at cutover.
- The engine pays V1 only at a price in wei per second, which is how a stock orchestrator advertises
  a USD-per-hour price. The first paid V1 job on preview confirms it.
- PymtHouse's calls to `/v1/served-tenants` go through the same mount as every engine route, which
  is tested with the engine's job routes; the served-tenant routes themselves need a real
  clearinghouse and are first run through the gateway on preview.
- `orchestrator-v1/` and the catalog's version and price-unit descriptor are on their own branches
  (`claude/orchestrator-v1`, `feat/catalog-capability-offers`) until merged with this one.
- Nothing here has run against the deployed clearinghouse, signer or orchestrators yet.

### Rollout

Preview first, then production.

1. The gateway is published at `inferenceGateway.repo`, branch `pymthouse/per-actor-engine`, and its
   commit is pinned as `inferenceGateway.ref`. Pin the new commit whenever that branch moves.
2. On the forked orchestrator, register the token-priced runner as
   `blueclaw/chat/qwen4-35b-a3b-tokens` (version `v2`) beside the current name. Point the current
   worker's `LPB_OPENAI_MODELS` at it, then drop the token registration under the old name.
3. Bring up the stock V1 orchestrator (`orchestrator-v1/`) and confirm the clearinghouse's runner
   list shows `blueclaw/chat/qwen4-35b-a3b` with version `v1` and a price per hour.
4. On `worker`, set the Dockerfile path, health check and pre-deploy command above, then
   `bash scripts/railway-deploy-builder.sh worker preview`. The database, `LPB_SECRET_KEY` and every
   other `LPB_*` variable stay, so allocations and their keys carry over.
5. Check with one payer: a router token and an API key on `/v1/chat/completions` and on
   `/v2/v1/chat/completions`; only that payer's allowance drops; OpenMeter shows both jobs under their
   apps; a prepaid top-up still funds the allocation (`npm run e2e:merchant-payments`).
6. Set `ROUTER_ADMIN_URL` to `https://router.pymthouse.com/v2`, move remaining clients to `/v2/v1/...`,
   and set `GATEWAY_ENGINE_ROUTES_FALLBACK=false` on the service.

To go back, deploy the engine image to `worker` again (`deploy/builder/engine/railway.json`, with its
Dockerfile path, `/livez` and pre-deploy command) and restore `LPB_OPENAI_MODELS`. The database is the
same engine's at the same revision, so nothing is migrated either way.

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

