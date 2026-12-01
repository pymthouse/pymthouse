# builder-core stack on Railway

PymtHouse hosts its own Livepeer payment clearinghouse and job router in the **PymtHouse** Railway
project, next to the existing services. This directory holds their images. The files started as
copies of the `deploy/railway` stack in the builder-core deployments repository.

| Railway service | Built from | Role | Public address (production; preview uses the `-test` names) |
|---|---|---|---|
| `batteries` | `batteries/` (clearinghouse-batteries v0.0.3) | Grants, allocations, the signer's authorize webhook and its Kafka | none |
| `signer` | `signer/` (livepeer/node v1.0.7) | Remote signer. Its key comes from the Turnkey wallet. | `signer.pymthouse.com` (port 8937) |
| `discovery` | `discovery/` | On-chain orchestrator discovery for the clearinghouse | none |
| `clearinghouse` | builder-core, `LPB_ROLE=clearinghouse` | M4 clearinghouse: tenants, grants, allocations. Public listener on 8080, private admin listener on 8081. | `clearing.pymthouse.com` (8080), `clearing-admin.pymthouse.com` (8081, admin key required) |
| `engine` | builder-core, `LPB_ROLE=work` | Enterprise job execution API, and the default PymtHouse app for builders | `router.pymthouse.com` (8080) |
| `clearinghouse-postgres`, `engine-postgres` | Railway Postgres | One database per engine | none |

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
| `signer` | `BATTERIES_PRIVATE_HOST=batteries.railway.internal`, `WEBHOOK_TOKEN` and `KAFKA_PRODUCER_TOKEN` (references to `batteries`), `SIGNER_RPC_URL`, `TURNKEY_ORG_ID`, `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_WALLET_NAME`, optional `TURNKEY_API_HOST` and `SIGNER_ETH_ADDR`, `PORT=8937` |
| `discovery` | `LIVEPEER_ONCHAIN_DISCOVERY_RPC_URL`, `PORT=8939` |
| `clearinghouse` | `LPB_ROLE=clearinghouse`, `LPB_HTTP_PORT=8080`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_HTTP_PRIVATE_HOST=::` (the default is loopback, which the admin domain and settlement cannot reach), `LPB_BATTERIES_URL`, `LPB_BATTERIES_TOKEN` (references `ENGINE_TOKEN`), `LPB_BATTERIES_GRANTS_TOKEN` (references `OPERATOR_TOKEN`), `LPB_DATABASE_URL` (references `clearinghouse-postgres`), `LPB_DISCOVERY_URL`, `LPB_SIGNER_URL` |
| `engine` | `LPB_ROLE=work`, `LPB_AUTH`, `LPB_CLEARINGHOUSE_URL=http://clearinghouse.railway.internal:8080`, `LPB_CLEARINGHOUSE_TOKEN` and `LPB_CLEARINGHOUSE_TENANT_ID` (from onboarding), `LPB_SECRET_KEY`, `LPB_SIGNER_URL`, `LPB_DATABASE_URL` (references `engine-postgres`) |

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
