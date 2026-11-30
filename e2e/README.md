# Local payment and usage loop

Run from the pymthouse checkout with Python 3.10+, Git, and Docker Compose 2.17+ on a Linux-container engine (amd64 images). The first run downloads the pinned source revisions and builds the application images. The runner generates separate credentials, creates a new Compose project per run, and removes its containers, volumes and credentials on exit. Runtime traffic stays inside the private Docker network. Each run starts with a fresh grant.

```sh
python e2e/run.py
```

Use `--keep` to preserve a run for inspection. Its project name is printed before startup. From `e2e/`, substitute that name for `PROJECT` in both places below. The generated compose.env contains source paths and image tags. The other files in the run directory contain disposable credentials.

```sh
docker compose --env-file .local/PROJECT/compose.env -p PROJECT ps
docker compose --env-file .local/PROJECT/compose.env -p PROJECT down --volumes --remove-orphans
```

After taking down a preserved project, remove its printed run directory to discard the generated credentials. The pinned Git checkouts remain in `.local/sources/` for the next run. To test a local change, use `--source builder=/path/to/checkout` (also accepts `settlement`, `m4`, and `batteries`). Each source checkout should contain only test or repository files.

## What the run proves

| Stage | Actions and assertions in USD |
| --- | --- |
| Seed | Bootstrap the private M4 admin, create a $5 tenant grant and transfer $1 into a new actor allocation. Capture its issued key and provision the Builder's sandbox app and recipient mapping in PostgreSQL. |
| Prepaid | Send signed sandbox Checkout and PaymentIntent webhooks for the same $20 gross capture. Deliver both again. After every response the M4 grant total is $25, $4 remains unallocated and the actor has $21. |
| Usage | Verify the live go-livepeer signer's signature using the private Geth chain. Authorize the actor with its allocation key, publish one simulated $2 signed-ticket event and its byte-identical replay to Batteries' authenticated Kafka topic. Wait until accounting consumes the replay. The actor has $19 available and $2 spent. The M4 feed must contain exactly one matching applied usage event. |
| Invoice | Create and mark a $7 sandbox usage invoice paid in settlement's stripefake. Deliver signed Stripe and OpenMeter webhooks through the producer and replay them. Wait for each worker outcome. The grant grows to $32, $11 remains unallocated, and the actor still has $19. |
| Failed execution and failed delivery | Start a separate tenant with a $15 grant and an $8 actor allocation for each case. The first worker receives a paid runner failure. In the second, the runner succeeds and the application reports a failed handoff. In both cases the worker credits $2 from the grant while the actor still has funds. A second, successfully delivered job costs $1. After replay and a worker restart, the actor has $7 available, Batteries shows $3 spent, and the grant has $5 unallocated. |

`sources.json` locks the cross-repository drafts to commits. The M4 draft builds on `releases/m4` at `4b900e4` and adds the allocation-ID precondition the bridge requires. On the unmodified release the bridge declines prepaid funding before writing the grant. Settlement uses the existing private grant top-up.

The delivery test calls the embedded engine. It checks that the failed job carries $2 in gross fees and $0 billable, and the delivered job carries $1 in each. The tenant grant funds the credit. Batteries retains both original charges. The fixture supplies the runner response and fee-bearing ticket events. [M4 cost classification](https://github.com/NE-Build-Track/livepeer-builder-core/blob/4b900e4ea16c5d62a55750d67f8338b5cfbdaac4/docs/contracts/payments.md#cost-classification)

The pinned go-livepeer image omits the USD fee from its authorization state and accounting event. The fixture therefore verifies that binary's real wallet signature, then supplies the explicit fee-bearing callback and ticket event at Batteries' documented protocol boundary. The debit, Kafka replay, ledger reads and settlement operations run in the actual services. The OpenMeter fixture implements the invoice read, customer read and paid transition used here. [Signer payment state](https://github.com/livepeer/go-livepeer/blob/4c0796460277e6db069fb9131891ab9f3401aa78/server/remote_signer.go) · [Batteries authorization](https://github.com/livepeer/clearinghouse-batteries/blob/03bc9fb5e15b073e68986ec0261e68d7ecd9598b/internal/store/auth.go)

## Services and ports

The Compose file publishes no host ports. Ports below are reachable from inside the project unless marked loopback. Builder, worker and the fixture share the M4 network namespace to reach the private admin listener. Geth, signer and Kafka TLS share the Batteries network namespace.

| Service | Internal address | Purpose |
| --- | --- | --- |
| `batteries` | `batteries:8080` webhook, `:8081` management, `:9094` metrics, loopback `:9092` Kafka | Authorizes the actor, consumes signed tickets and maintains the wholesale ledger in SQLite. |
| `kafka-tls` | `batteries:9093` | TLS front end for the embedded broker. The signer and test producer authenticate with SASL/PLAIN. |
| `signer-wallet` | Offline one-shot CLI | Geth creates the signer's wallet in the run's `signer-data` volume with the generated password before go-livepeer starts. The signer unlocks this keystore with its mounted password file. |
| `geth` | `batteries:8545` RPC, `:8546` WebSocket | The Livepeer confluence test image contains a private dev chain with the protocol contracts. The fixture discovers its controller from its initialization log. |
| `signer` | `batteries:8937`, CLI on loopback `:7935` | Stock go-livepeer remote signer using a newly created local wallet and the Batteries authorization webhook. |
| `m4` | `m4:8080` public tenant API, loopback `:8081` private admin API | Tenant enrollment, allocation keys and funding using Batteries. Both listeners are private to this stack. |
| `postgres` | `postgres:5432` | Builder migrations, recipient route and durable payment receipts. |
| `builder` | `m4:3001` | Real Next.js app handling signed `/webhooks/stripe/sandbox` requests. |
| `redpanda` | `redpanda:9092`, admin `:9644` | Kafka transport for settlement's Stripe, OpenMeter and dead-letter topics. |
| `topics` | One-shot CLI | Runs `settlementctl topics ensure` before processing. |
| `redis` | `redis:6379` | Settlement's idempotency and retry state. |
| `producer` | `producer:8080` | Validates signed Stripe and Standard Webhooks inputs and hands them to settlement Kafka. |
| `worker` | `m4:8181` | Consumes the producer events, reads the invoice and applies the grant refill. The fixture checks processed and duplicate counters. |
| `stripefake` | `stripefake:12111` | Settlement's local Stripe implementation. The test explicitly delivers signed events so it can control replay order. |
| `openmeter` | `openmeter:8888` | In-memory Custom Invoicing fixture. Each test loads a unique invoice. It also serves an empty runner discovery list at `/discovery` for the M4 clearinghouse. |
| `fixture` | One-shot commands in the M4 namespace | Seeds M4, drives the webhooks, verifies the signature and checks ledger state after replay. |
| `delivery-worker` | One-shot embedded work engine in the M4 namespace | Uses the M4 engine package, a local runner fixture and the actual tenant funding and usage APIs to test failed-job credits. |

## Environment

`run.py` supplies every value below. Generated credentials and the fixture CA are confined to the ignored run directory. The Docker daemon and Git use the developer's normal local configuration for pulling public images and source.

| Consumer | Variables and meaning |
| --- | --- |
| Compose | `HARNESS_DIR`, `RUN_DIR` locate the harness and generated service files. `BUILDER_SRC`, `SETTLEMENT_SRC`, `M4_SRC`, `BATTERIES_SRC` select build contexts. `BUILDER_TAG`, `SETTLEMENT_TAG`, `M4_TAG` label local images. `COMPOSE_DISABLE_ENV_FILE=1` prevents loading a developer's default Compose environment. |
| Batteries / Kafka TLS | `batteries.toml` configures the listeners, ledger and topic. Generated `batteries-creds.toml` holds separate grant-management, allocation-management, signer-webhook, accounting-reader and Kafka-producer credentials. The TLS relay reads its generated certificate and key from mounted files. |
| M4 | `LPB_ROLE=clearinghouse`, `LPB_ENGINE_ID=e2e-clearinghouse`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_BATTERIES_URL`, `LPB_SIGNER_URL`, `LPB_DISCOVERY_URL` and `LPB_DEFAULT_CURRENCY=USD` configure M4 and its endpoints. Generated `LPB_BATTERIES_TOKEN` and `LPB_BATTERIES_GRANTS_TOKEN` authorize their respective management operations. The upstream image defaults `LPB_HTTP_HOST` and `LPB_HTTP_PORT` to the public listener and `LPB_DATABASE_URL` to its local SQLite volume. |
| Signer | `LOCAL_CONTROLLER` is discovered from the local Geth chain. `WEBHOOK_TOKEN` authenticates the signer to Batteries. `LP_KAFKAUSER` and `LP_KAFKAPASSWORD` authenticate publication; `SSL_CERT_FILE` trusts the local Kafka TLS issuer. A mounted one-run password protects the signer's new keystore. |
| Embedded delivery worker | The test calls the Python engine with `role=work`, `delivery_credit_back=True`, its own SQLite database, and a generated key. It uses the M4 tenant credential issued to each test tenant. One case accepts M4's execution outcome. The other selects `delivery_confirmation=application` and reports the final handoff through the embedded API. `PYTHONPATH=/opt/e2e-python` supplies the fixture's Kafka client. |
| PostgreSQL | `POSTGRES_USER=e2e`, `POSTGRES_DB=e2e`, generated `POSTGRES_PASSWORD`. |
| Builder | `DATABASE_URL` points to this project's PostgreSQL. `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `AUTH_TOKEN_PEPPER` configure the local instance; `NEXT_TELEMETRY_DISABLED=1`. `STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET` verifies the simulated capture. `PYMTHOUSE_PAYMENT_BRIDGE=m4`, `M4_PUBLIC_URL`, `M4_PRIVATE_URL`, `M4_ADMIN_TOKEN` and `M4_TENANT_TOKENS` select the M4 listeners and actor-bound tenant funding route. |
| Settlement messaging | `SETTLEMENT_KAFKA_BROKERS`, `SETTLEMENT_KAFKA_TOPIC_STRIPE`, `SETTLEMENT_KAFKA_TOPIC_OPENMETER`, `SETTLEMENT_KAFKA_TOPIC_DLQ` and `SETTLEMENT_KAFKA_REQUIRED_ACKS=1` configure the isolated single-broker Redpanda. |
| Producer and stripefake | `SETTLEMENT_HTTP_ADDR` binds the producer. Generated `SETTLEMENT_STRIPE_WEBHOOK_SECRETS` and `SETTLEMENT_STRIPE_SANDBOX_WEBHOOK_SECRETS` belong to their respective routes. `SETTLEMENT_OPENMETER_WEBHOOK_SECRETS` verifies Standard Webhooks signatures. `SETTLEMENT_STRIPEFAKE_ADDR` binds stripefake; an empty `SETTLEMENT_STRIPE_WEBHOOK_URL` lets the fixture deliver and replay each event. |
| Settlement worker | `SETTLEMENT_KAFKA_CONSUMER_GROUP`, `SETTLEMENT_START_OFFSET=first`, `SETTLEMENT_METRICS_ADDR`, `SETTLEMENT_REDIS_URL`, `SETTLEMENT_OPENMETER_URL`, `SETTLEMENT_STRIPE_API_BASE` select the local services. `SETTLEMENT_STRIPE_SECRET_KEY` and `SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY` are fake-compatible generated test keys. `SETTLEMENT_STRIPE_CHARGE_MODEL` sets the default, and the fixture invoice supplies its sandbox Connect routing. `SETTLEMENT_PAYMENT_BRIDGE=m4`, `M4_PRIVATE_URL`, `M4_ADMIN_TOKEN`, and `SETTLEMENT_M4_CUSTOMER_GRANTS` bind the approved OpenMeter customer to the seeded grant. |
