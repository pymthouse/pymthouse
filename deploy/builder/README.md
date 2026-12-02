# builder-core stack on Railway

PymtHouse hosts its own Livepeer payment clearinghouse in the **PymtHouse** Railway project, next
to the existing services and settlement. The enterprise job router (the work engine) runs in its
own project, **pymthouse-gateway**, so it scales apart from the clearinghouse and reaches it only at
its public addresses, exactly as a builder's own worker does. This directory holds their images. The files started as
copies of the `deploy/railway` stack in the builder-core deployments repository.

| Railway service | Built from | Role | Public address (production; preview uses the `-test` names) |
|---|---|---|---|
| `batteries` | `batteries/` (clearinghouse-batteries v0.0.3) | Grants, allocations, the signer's authorize webhook and its Kafka | none |
| `signer` | `signer/` (livepeer/node v1.0.7) | Remote signer. Its key comes from the Turnkey wallet. | `signer.pymthouse.com` (port 8937) |
| `discovery` | `discovery/` | On-chain orchestrator discovery for the clearinghouse | none |
| `clearinghouse` | builder-core, `LPB_ROLE=clearinghouse` | M4 clearinghouse: tenants, grants, allocations. Public listener on 8080, private admin listener on 8081. | `clearing.pymthouse.com` (8080), `clearing-admin.pymthouse.com` (8081, admin key required) |
| `engine` (project pymthouse-gateway) | builder-core, `LPB_ROLE=work` | Enterprise job execution API, and the default PymtHouse app for builders | `router.pymthouse.com` (8080) |
| `clearinghouse-postgres`, `engine-postgres` | Railway Postgres | One database per engine, in its engine's project | none |

Builders can also run their own work engine against the hosted clearinghouse.

## Deploy

```bash
bash scripts/railway-deploy-builder.sh <service> <preview|production>
```

- `batteries`, `signer` and `discovery` upload this repository.
- `clearinghouse` and `engine` check out `builderCore.repo` at `builderCore.ref` from
  `config/railway/stack.json`, and add `deploy/builder/engine`. Set `BUILDER_CORE_REF` to deploy
  another ref.
- Deploy in this order: batteries, signer, discovery, clearinghouse, engine. The engine needs its
  tenant credentials first (see below).

## Variables

Services refer to each other's variables, so each token is set once on `batteries`.

| Service | Variables |
|---|---|
| `batteries` | `OPERATOR_TOKEN`, `ENGINE_TOKEN`, `WEBHOOK_TOKEN`, `KAFKA_READER_TOKEN`, `KAFKA_PRODUCER_TOKEN` (64 lowercase hex each), `PORT=8081` |
| `signer` | `SIGNER_DISCOVERY_URL=http://discovery.railway.internal:8939` and `SIGNER_DISCOVERY_GRANTS=fc00::/7,10.0.0.0/8` (serves `GET /discover-orchestrators` for SDK clients), `BATTERIES_PRIVATE_HOST=batteries.railway.internal`, `WEBHOOK_TOKEN` and `KAFKA_PRODUCER_TOKEN` (references to `batteries`), `SIGNER_RPC_URL`, `TURNKEY_ORG_ID`, `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_WALLET_NAME`, optional `TURNKEY_API_HOST` and `SIGNER_ETH_ADDR`, `PORT=8937` |
| `discovery` | `LIVEPEER_ONCHAIN_DISCOVERY_RPC_URL`, `PORT=8939` |
| `clearinghouse` | `LPB_ROLE=clearinghouse`, `LPB_HTTP_PORT=8080`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_HTTP_PRIVATE_HOST=::` (the default is loopback, which the admin domain and settlement cannot reach), `LPB_BATTERIES_URL`, `LPB_BATTERIES_TOKEN` (references `ENGINE_TOKEN`), `LPB_BATTERIES_GRANTS_TOKEN` (references `OPERATOR_TOKEN`), `LPB_DATABASE_URL` (references `clearinghouse-postgres`), `LPB_DISCOVERY_URL`, `LPB_SIGNER_URL` |
| `engine` | `LPB_ROLE=work`, `LPB_AUTH`, `LPB_CLEARINGHOUSE_URL` (the clearinghouse's public address, e.g. `https://clearing.pymthouse.com`), `LPB_SIGNER_URL` (the signer's public address), no `LPB_DISCOVERY_URL` (it reads the clearinghouse's runner list), `LPB_CLEARINGHOUSE_TOKEN` and `LPB_CLEARINGHOUSE_TENANT_ID` (from onboarding), `LPB_SECRET_KEY`, `LPB_SIGNER_URL`, `LPB_DATABASE_URL` (references `engine-postgres`) |

**Job events to OpenMeter.** A work engine built from a builder-core ref that has job events
(`pymthouse/livepeer-builder-core` `feat/usage-events`, not yet in `builderCore.ref`) sends a
`livepeer.job.delivered` and a `livepeer.job.cost` CloudEvent per job, and a cost correction's difference
as another `livepeer.job.cost`. On `engine`:

| Variable | Value |
|---|---|
| `LPB_USAGE_EVENTS_URL` | OpenMeter's ingest route, e.g. `http://openmeter.railway.internal:8888/api/v1/events` for the self-hosted stack |
| `LPB_USAGE_EVENTS_TOKEN` | An OpenMeter key that can only ingest (unset for the self-hosted stack, which takes no key) |
| `LPB_USAGE_EVENTS_SUBJECT_ATTRIBUTE` | `billing_subject`: each event's subject is the payer's OpenMeter customer |
| `LPB_JWT_ATTRIBUTE_CLAIMS` | `client_id=client_id,external_user_id=external_user_id,billing_subject=billing_subject_key`, with `LPB_AUTH` including `jwt` and PymtHouse's issuer as `LPB_JWT_ISSUER`. PymtHouse tokens carry `client_id` (the app's public client) and `external_user_id` as claims, and no `azp`. Signer tokens leave out `billing_subject_key` for an owner or an Explorer, so the router's tokens must carry it for every payer, the owner's bare id included, or those events take the token's `sub` as their subject |

The meters that read these events are `livepeer_job_deliveries`, `livepeer_job_delivered_ms`,
`livepeer_job_wholesale_usd` and `livepeer_job_network_eth`, defined once in
`src/lib/openmeter/job-event-meters.ts` (the Konnect catalog bootstrap and both
`docker/openmeter/config*.yaml` take them from there). They were tried against the self-hosted
OpenMeter (v1.0.0-beta.232); Konnect's ingest route has not been tried with them yet.

**Signer key.** The signer keeps PymtHouse's Turnkey automation.
- At each start, `signer-turnkey-bootstrap` exports the wallet account into a keystore under
  `/run/signer-key`, never the volume. The keystore is encrypted with a password made for that start.
- Without `TURNKEY_ORG_ID`, the signer takes `SIGNER_ACCOUNT`, `SIGNER_KEYSTORE_JSON` and
  `SIGNER_KEYSTORE_PASSWORD` instead.
- There is no default account or RPC URL.

**First start of a clearinghouse.**
1. Issue the admin key once, inside the container. Run `lpb bootstrap-admin` with
   `LPB_DATABASE_URL` rewritten the way `engine/entrypoint.py` does.
2. Onboard the PymtHouse tenant on the private listener: `POST :8081/v1/clearinghouse/tenants`.
3. Set the returned tenant id and `admin_key.token` on `engine` as `LPB_CLEARINGHOUSE_TENANT_ID` and
   `LPB_CLEARINGHOUSE_TOKEN`, then deploy the engine.
4. The admin key is pymthouse's and settlement's `M4_ADMIN_TOKEN`.

## Discovery

One discovery service, on the clearinghouse side.

- **builder-core** reads runners from one address, `LPB_DISCOVERY_URL`, in livepeer/node's
  `/discovery` format.
  - The clearinghouse points it at the private `discovery` service.
  - A work engine leaves it unset. It then defaults to the clearinghouse's runner list,
    `{LPB_CLEARINGHOUSE_URL}/v1/clearinghouse/discovery`, read with its tenant key.
  - builder-core never calls the signer's `/discover-orchestrators`.
- **The signer** answers `GET /discover-orchestrators` only when it is configured with sources.
  - PymtHouse SDK clients (`livepeer_gateway.discover_orchestrators` with a signer URL) use that
    route, so the signer polls the same discovery service.
- **Workers**, ours in pymthouse-gateway and builders' own, need no discovery service. Every runner
  list comes from one place, and a worker sees the runners the clearinghouse will pay for.

