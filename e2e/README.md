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

### Running against the unpushed bridge worktrees

The M4 payment bridge currently spans three local worktrees. Build them in place of the pins:

```sh
python e2e/run.py \
  --source m4=/home/elite/repos/wt/builder-core-m4-integration \
  --source builder=/home/elite/repos/wt/pymthouse-bridge \
  --source settlement=/home/elite/repos/wt/settlement-bridge
```

| Component | Local worktree | What it adds |
| --- | --- | --- |
| `m4` | `wt/builder-core-m4-integration` (detached, uncommitted) | builder-core with the conditional allocation top-up (`expected_allocation_id` on `POST /v1/clearinghouse/tenants/{t}/actors/{a}/allocation/top-up`) and the work role's own allot route (`POST`/`GET /v1/actors/{actor_id}/allocation`, T41), on top of upstream #204. No delivery credit-back. |
| `builder` | `wt/pymthouse-bridge` (`bridge/prepaid-hardening`) | Admin-only M4 calls, namespaced operation refs, per-plane tenant binding, M2M route registration, durable receipts, reconcile and the operator release script. |
| `settlement` | `wt/settlement-bridge` (`bridge/invoice-refill-hardening`) | Customer-metadata grant binding frozen on the Stripe draft, namespaced `invoice-grant` refs, the paid-invoice sweep and the prepaid crossover refusal. |

Batteries stays at its pin. `sources.json` pins `builder` and `settlement` to these branches as pushed to #621 and settlement #10. **`m4` still pins the earlier #207 draft**, which has the conditional top-up but not the work role's allot route. Test mode does not need that route, but dev mode does, so start dev mode with `--source m4=…` until the builder-core changes are committed and `m4` is repinned to them.

### Delivery credit-back (follow-on, ELI-311)

The failed-execution and failed-delivery credit-back stage needs builder-core's delivery credit code (#207). The `m4` worktree above carries no delivery credit, so that stage is off by default. Pass `--with-delivery-credit` with an M4 source that has delivery credit to build the `delivery-worker` image and run it last. Credit-back is tracked as follow-on ELI-311; the stage is kept, not deleted.

## Dev mode

Dev mode starts the same split stack, seeds one demo tenant and app, and leaves it running so a person can click through a purchase. PymtHouse runs on **real Stripe TEST mode**: the Checkout page is Stripe's, the card is `4242 4242 4242 4242`, and Stripe's events reach PymtHouse through a `stripe listen` that `run.py` runs on the host. Everything else stays local:

| Money path | Driven by | Stripe |
| --- | --- | --- |
| Prepaid purchase (grant + allocation) | The human on Stripe Checkout; PymtHouse's sandbox webhook | Real test mode, on the demo app's TEST connected account |
| Usage (allocation debit) | `dev.py usage`: a simulated fee-bearing ticket event at Batteries, as the usage stage does | None |
| Usage invoice (grant refill) | `dev.py invoice`: settlement's draft, issuing and paid hooks, as the invoice stage does | settlement's `stripefake` and the OpenMeter fixture |

There are no orchestrators and no paid jobs.

### Prerequisites

- Docker Compose 2.17+, Python 3.10+, Git (as for test mode).
- The Stripe CLI, logged in to the test-mode sandbox platform (`stripe login`; `stripe config --list` shows its `test_mode_api_key`). Its key expires; when it has, Stripe answers 401 and dev mode stops before building anything with "Stripe refused the test key ... Run `stripe login`". `STRIPE_TEST_SECRET_KEY` overrides the CLI's key. Only `sk_test_` and `rk_test_` keys are accepted. The key is passed to the CLI through its environment and to PymtHouse through the run directory's `builder.env`, and is never printed. `stripe listen` itself always uses the CLI.
- Free host ports 3001, 18080, 18081, 18090, 18181, 18280 and 18888 on 127.0.0.1, plus 3010 for the livepeer app (`--livepeer-port PORT` moves it; a resumed project keeps its port). Dev mode checks them before building anything.

### Start

From the pymthouse checkout, with the four local worktrees:

```sh
python e2e/run.py --dev --keep \
  --source m4=/home/elite/repos/wt/builder-core-m4-integration \
  --source builder=/home/elite/repos/wt/pymthouse-bridge \
  --source settlement=/home/elite/repos/wt/settlement-bridge \
  --source livepeer=/home/elite/repos/wt/livepeer-pymthouse
```

Without `--source`, the pinned commits are used for m4, builder and settlement. The livepeer app has no pin: it runs only when `--source livepeer=DIR` is given (Compose profile `livepeer`). The first start builds every image, including the livepeer app's Next.js production build, and can take more than ten minutes.

#### Turnkey sign-in and OpenMeter

By default PymtHouse runs without Turnkey or OpenMeter. Its `/login` page then fails (it needs Turnkey), so sign in at `/login/admin` with an admin token from `scripts/bootstrap-admin.ts`. Route registration skips stamping OpenMeter (`openmeter_grant_metadata: "skipped"`).

`--pymthouse-env FILE` connects both. It takes only the Turnkey settings (`NEXT_PUBLIC_ORGANIZATION_ID`, `NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID`, `TURNKEY_*`, `NEXT_PUBLIC_TURNKEY_*`) and the `OPENMETER_*` settings from that file, usually your pymthouse checkout's `.env`. Stripe keys, the database, NextAuth and every other value there are ignored, so a live Stripe key in that file never reaches the stack. The run directory keeps the file's path and reads it again on every start. A rotated key therefore needs only a `--resume`, and `--resume --pymthouse-env FILE` connects a project that was started without the option. The start summary names the connected providers.

With the option, these calls reach the real services:

- **Turnkey:** sign-in, which creates users in that Turnkey organization. The Turnkey auth proxy config must allow the origin `http://localhost:3001`.
- **OpenMeter:** customer reads and metadata writes, including the `m4_grant_id` stamp on the payer's customer when a route is registered.

Settlement still uses the OpenMeter fixture and stripefake, so `dev.py invoice` is unaffected.

`run.py --dev` stays in the foreground until Ctrl-C. Ctrl-C stops `stripe listen` and removes the project, unless `--keep` was given, in which case the containers, volumes and run directory stay. `python e2e/run.py --dev --keep --resume [PROJECT]` restarts a kept project without seeding it again. It reads the webhook secret again and recreates PymtHouse if the secret changed. `python e2e/dev.py down` removes it.

### What the seed does

1. Onboards the demo M4 tenant with a $0 grant, keeping its tenant admin key, which is shown once.
2. Finds the demo app's TEST connected account by its metadata tag `pymthouse_e2e_dev=demo-app`, or creates one. The account is reused across runs. It is a platform-controlled (Custom) account, the only kind whose onboarding the API can complete. The account is created with Stripe's test-mode verification values: individual with DOB 1901-01-01, ID `000000000`, address `address_full_match`, URL `https://accessible.stripe.com`, bank token `btok_us_verified`, and ToS accepted. The seed then waits until `charges_enabled` and `details_submitted`.
3. Reads the CLI's webhook signing secret (`stripe listen --print-secret`) before PymtHouse starts. It sets that secret as `STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET` and the key as `STRIPE_SANDBOX_SECRET_KEY`. PymtHouse tells a Connect delivery from a platform delivery by which endpoint secret verifies it, and it refuses an end-user prepaid payment unless that payment is Connect-signed. `stripe listen` signs both of its forwards with one secret. If that secret were also the platform secret, every delivery would verify as platform and every end-user purchase would be refused (`invalid_prepaid_payment`). So `STRIPE_SANDBOX_WEBHOOK_SECRET` is a generated secret that nothing signs with. As a result, platform-only flows, such as owner top-ups, are refused in dev mode.
4. Inserts the app rows (`seed.sql`, with the real `acct_` and `stripe_livemode=false`). It then runs `builder-scripts/connect-sync.ts`, which is mounted into PymtHouse and calls PymtHouse's own `syncMerchantConnectStatus`. That records the account's readiness flags from Stripe's read of the account.
5. Starts the tenant work engine and cuts the app over: it binds the sandbox tenant and switches the authority to `m4`. No user is allotted here. The livepeer app allots each user at sign-in through the work engine's `POST /v1/actors/{id}/allocation`, which keeps the key M4 hands over in the engine's SecretStore, and then registers the user's PymtHouse route. Without the app, `dev.py allot --actor ID` does the same.
6. Bootstraps the work engine's admin key, then issues the livepeer app's keys on the work engine: a `tenant_admin` key for the engine's tenant (`ENGINE_ADMIN_TOKEN`, which allots), an auditor key (`ENGINE_READER_TOKEN`) and `usr_demo_adam`'s actor key (`BUILDER_API_KEY`). With `--source livepeer=…`, it writes the app's env and instance config and starts the app, its Postgres and its migration.
7. Starts `stripe listen --forward-to http://localhost:3001/webhooks/stripe/sandbox --forward-connect-to` (same URL) and prints the summary.

### Services, ports and credentials

| Service | Host address (127.0.0.1 only) | Notes |
| --- | --- | --- |
| PymtHouse | http://localhost:3001 | `next dev`; the first request to each route compiles it |
| livepeer app | http://localhost:3010 (`--livepeer-port`) | Must be reached as `localhost`: PymtHouse replaces other plain-http return URLs |
| Tenant work engine | http://127.0.0.1:18280 | `LPB_ROLE=work`, its own SQLite and SecretStore in volume `engine-data` |
| M4 public tenant API | http://127.0.0.1:18080 | |
| M4 private admin API | http://127.0.0.1:18081 | Bound to all interfaces in dev mode (`LPB_HTTP_PRIVATE_HOST=0.0.0.0`), so any service in the project can reach it |
| Batteries management | http://127.0.0.1:18181 | `Livepeer-Clearinghouse-Token` header |
| Settlement producer | http://127.0.0.1:18090 | |
| OpenMeter fixture | http://127.0.0.1:18888 | |

The services above, and M4's namespace (where PymtHouse runs, so it can call api.stripe.com), also join an `edge` network that is not internal. Test mode keeps its internal-only network; `compose.dev.yaml` is layered only in dev mode.

The run directory is `e2e/.local/<project>/`, and `e2e/.local/dev-current` names the latest dev project. Its `context.json` holds the generated credentials: `m2m_secret` (the app's M2M secret for `m2m_e2e`), `admin` (M4 private admin), `tenant_token` (tenant admin key), `engine_admin`, `engine_tenant_admin`, `engine_reader` and `engine_actor_key` (work engine), and `cron_secret`. `stripe-listen.log` is the forwarder's output. For example: `jq -r .m2m_secret e2e/.local/$(cat e2e/.local/dev-current)/context.json`.

### Commands against the running stack

`python e2e/dev.py [--project NAME] COMMAND` acts on the latest dev project:

| Command | What it does |
| --- | --- |
| `status` | The grant (total, unallocated), every allotted actor's allocation (granted, spent, available) and PymtHouse's prepaid receipts |
| `checkout [--actor ID] --usd 20` | The tenant backend's call: `POST /api/v1/apps/app_e2e/billing/wallet/top-up` for the actor. It prints the Stripe Checkout URL |
| `usage --actor ID --usd 2` | Publishes one simulated ticket event that debits the actor |
| `invoice --usd 7` | Creates and pays one sandbox usage invoice through settlement. The grant grows by the amount, all of it unallocated |
| `reconcile` | `POST /api/internal/clearinghouse/reconcile` with `CRON_SECRET` |
| `release RECEIPT [--reason …]` | `scripts/clearinghouse-release-receipt.ts --apply` for a receipt `status` lists |
| `allot --actor ID` | Allots a user $0 through the work engine's `POST /v1/actors/{id}/allocation` (with the tenant admin key) and registers its PymtHouse route, as the app does at sign-in |
| `down` | Removes the project, its volumes and its run directory |

`usage` authorizes at Batteries with a second API key that Batteries issues for the actor's allocation (`POST /v1/api-keys` with the harness's management credential). The work engine keeps the key that M4 handed over and never reveals it. M4's allocation id is Batteries' allocation id, so the debit lands on the same allocation.

### Click-through

1. Open http://localhost:3010 and sign in (mock sign-in is `usr_demo_adam`). On sign-in, the app allots the user $0 on the work engine and registers its route at PymtHouse.
2. Run `python e2e/dev.py status`. The grant is $0 and `usr_demo_adam` has $0 available.
3. In the app, go to Settings, then Plan, and buy the $20 pack. On Stripe's Checkout page, pay with `4242 4242 4242 4242`, any future expiry, any CVC and any ZIP.
4. `stripe-listen.log` shows `checkout.session.completed` and `payment_intent.succeeded` answered 200 by `/webhooks/stripe/sandbox`. `status` then shows the grant total +$20, the actor's allocation +$20, and the receipt `completed`. The plan page shows the new balance.
5. Run `python e2e/dev.py usage --actor usr_demo_adam --usd 2`. The actor's available balance drops by $2 and its spend rises by $2.
6. Run `python e2e/dev.py invoice --usd 7`. The grant total grows by $7, all of it unallocated, and the actor is unchanged.

Without the livepeer app, run `python e2e/dev.py allot --actor usr_demo_adam`, then `python e2e/dev.py checkout --usd 20` prints a Checkout URL for `usr_demo_adam` to open in a browser.

### Troubleshooting

- **"Stripe refused the test key"**: the CLI's key expired. Run `stripe login`, or export `STRIPE_TEST_SECRET_KEY`.
- **A port is in use**: another dev project, or a local PymtHouse or livepeer, is running. `docker ps --filter publish=3001` shows which. For the livepeer app's port, start with `--livepeer-port` set to a free one.
- **The payment succeeded but nothing moved**: check `stripe-listen.log` for the events and their HTTP status, and PymtHouse's log (`[stripe-webhook]` lines) for the reason. A 401 `invalid_signature` means PymtHouse has another secret than the CLI. Restart with `--resume` so PymtHouse gets the CLI's current secret. A 400 `invalid_prepaid_payment` means PymtHouse refused the payment itself, for example a platform-signed end-user payment or a payer with no registered route. Then run `dev.py status`. A receipt in `retry_due` is completed by `dev.py reconcile` once it is due. A receipt in `needs_operator` needs `release` (see "Allocation replaced after route registration").
- **The shared sandbox platform**: staging uses the same test-mode platform. Staging's endpoint also receives dev-mode events, and `stripe listen` forwards staging's events here. Expect unrelated deliveries in `stripe-listen.log`. A Checkout for another app has no route here and is refused.
- **The connected account is not charges-enabled**: the seed prints `requirements.currently_due`. Delete the account in the Stripe test Dashboard (Connect, then Accounts) and start again to create a fresh one.
- **Logs**: `docker compose --env-file e2e/.local/PROJECT/compose.env -f e2e/compose.yaml -f e2e/compose.dev.yaml -p PROJECT logs -f builder engine livepeer`.

### livepeer wiring: open items

The `livepeer` profile follows the app's `docs/pymthouse-local-stack.md` and `.env.example` at commit `673d1e0`. The app runs as that doc says, with `next dev`, in the image built from its Dockerfile's `build` stage (Node 22, pnpm). The production image refuses mock sign-in ("only available in development or with MOCK_ONLY=1"). Its migration is the same `migrate.cjs` that its `deploy/compose.yaml` runs. Its env (`livepeer.env`) uses the names in its `.env.example`: `ENGINE_URL=http://engine:8080`, `ENGINE_ADMIN_TOKEN` (a tenant admin key on the work engine), `ENGINE_READER_TOKEN`, `BUILDER_API_KEY` (the work engine's key for `usr_demo_adam`), `PYMTHOUSE_URL=http://m4:3001`, `PYMTHOUSE_CLIENT_ID=app_e2e`, `PYMTHOUSE_M2M_CLIENT_ID=m2m_e2e`, `PYMTHOUSE_CLIENT_SECRET`, `PYMTHOUSE_LIVEMODE=false`, and an empty `CLEARINGHOUSE_URL` and `MOCK_ONLY`. Still open:

- `CLEARINGHOUSE_URL` is empty, as the doc asks. The console's grant views report the provider as not verified.
- The instance config is the app's `full` preset with `payments.provider = "pymthouse"` and packs of $10, $20 and $50 (`payments.pymthouse.packs`). The provider's defaults have no $20 pack, and it sells no custom amounts unless `payments.pymthouse.topUp` is set.

## What the run proves

Money is read from M4's admin API directly (never through the fault proxy) and from Batteries; receipt state is read from the Builder's PostgreSQL. The seed, prepaid and usage stages assert absolute balances; every later stage asserts deltas from its own snapshots, so those stages do not depend on one another's amounts.

| Stage | Actions and assertions in USD |
| --- | --- |
| Seed | Bootstrap the private M4 admin, onboard a tenant with a $5 grant and allot $1 to the main actor (capturing its key). Insert the Builder's owner, the app's public and M2M clients, its sandbox Connect billing and end user. Cut the app over as an operator would: `scripts/clearinghouse-bind-app-tenant.ts --sandbox-tenant`, then register the end user's route with `PUT /api/v1/apps/{client}/users/{user}/clearinghouse-route` under the app's M2M Basic credential (M4 confirms the actor holds the allocation), then `--authority m4`. No route is inserted directly. |
| Prepaid | With the settlement worker and the signer stopped and no work engine running, send signed sandbox Checkout and PaymentIntent webhooks for one $20 gross capture whose metadata is what Checkout pins from the registered route. Deliver both again. After every response the grant total is $25, $4 remains unallocated and the actor has $21; the receipt is `completed` on its first attempt. |
| Usage | Verify the live go-livepeer signer's signature using the private Geth chain. Authorize the actor with its allocation key, publish one simulated $2 signed-ticket event and its byte-identical replay to Batteries' authenticated Kafka topic. Wait until accounting consumes the replay. The actor has $19 available and $2 spent. The M4 usage feed has exactly one matching applied event. |
| Invoice | The OpenMeter customer carries `m4_grant_id`. A $7 usage invoice goes through the worker's draft and issuing hooks: the worker creates the Stripe draft, freezes `m4_grant_id` on it (asserted before payment) and finalizes it. stripefake takes payment; the signed Stripe `invoice.paid` event, the OpenMeter paid notification and both replays follow. The grant grows $7, all of it unallocated, the actor is unchanged, and M4 receives the one `invoice-grant:v1:sbx:om:<id>` ref twice (event and notification) and applies it once. |
| Owner top-up | A platform-signed $3 owner top-up (no Connect account, `owner_user_id`) and its replays fund the grant only: total and unallocated +$3, no allocation leg, receipt `completed` under account `platform`. |
| Crossover into pymthouse | A prepaid PaymentIntent that also carries `openmeter_invoice_id` is refused with 400; no receipt, no money. |
| Crossover into settlement | A Stripe `invoice.paid` event for a bound customer's invoice that carries `pymthouse_topup` is dead-lettered as `m4_prepaid_crossover`; the OpenMeter invoice stays unpaid, M4 is never called. |
| M4 unreachable during the prepaid webhook | The proxy refuses every bridge connection to M4. PaymentIntent and Checkout webhooks for $5 answer 500; the receipt is `retry_due` after two attempts with no grant leg and no money moved. After restore, a reconcile inside the backoff leases nothing; once `next_attempt_at` is due, reconcile completes it. Grant and allocation +$5 once; replays answer 200 without moving money. |
| Lost answer and failed second leg | (1) M4 applies a $6 grant leg but the proxy drops its answer: webhook 500, receipt `retry_due` with no grant checkpoint, grant already +$6. Reconcile resends the same `prepaid-grant` ref, M4 answers it again without applying it, and the allocation leg completes. (2) A $2 payment's allocation leg is refused once after the grant leg checkpointed (`grant_applied_at`): reconcile runs only the allocation leg. Each payment moves the grant and allocation exactly once. |
| Allocation replaced after route registration | See below. |
| Refill while M4 is unreachable | A bound $5 invoice is issued. With the proxy refusing the worker's M4 calls, its paid event exhausts the retry budget and is dead-lettered (`retry_exhausted`); OpenMeter shows it paid and the grant is unchanged. After restore, two sweeps leave it alone (it is younger than the ten-minute minimum age); the stage then backdates its `updatedAt` and the next sweep refills the grant $5. Later sweeps replay the same ref without moving money. |
| Failed execution and failed delivery (`--with-delivery-credit` only) | Start a separate tenant with a $15 grant and an $8 actor allocation for each case. The first worker receives a paid runner failure. In the second, the runner succeeds and the application reports a failed handoff. In both cases the worker credits $2 from the grant while the actor still has funds. A second, successfully delivered job costs $1. After replay and a worker restart, the actor has $7 available, Batteries shows $3 spent, and the grant has $5 unallocated. |

### Allocation replaced after route registration

The actor is revoked and allotted again, and the route is not re-registered, so the payment still pins the first allocation. The bridge's behaviour depends on when the swap happens:

- **Before the payment.** The saga reads the actor before moving any money (`verifyAllocation`) and finds another allocation. The receipt goes to `needs_operator` with no grant leg, and nothing moves. M4's `expected_allocation_id` refusal is never reached on this path.
- **Between the legs.** The allocation leg is refused once so the grant leg checkpoints, then the actor is swapped. Reconcile sends the allocation leg with the pinned `expected_allocation_id`; M4 refuses it with 400 and the receipt goes to `needs_operator`. The stage reads the grant before and after: the gross $4 is in it, unallocated, and the new allocation holds nothing. The old allocation is revoked; M4's actor read only shows the current one, so the proxy log is the evidence that nothing was sent to it.

The operator then re-registers both users to their new allocations and runs `scripts/clearinghouse-release-receipt.ts --apply` for each receipt. Release records the operator and reason in `last_error` and makes the receipt due. Reconcile replays it with the ids its payment pinned, because re-registering a route only affects payments created afterwards. Both receipts return to `needs_operator` (the second after another 400), and nothing moves. A replaced allocation therefore needs a manual allocation top-up, or a refund in Stripe; release alone cannot repoint a captured payment. When the swap happened between the legs, a refund also leaves the gross in the grant, so the operator must account for it there.

### How faults are injected

- M4 itself is never stopped. `m4-proxy` (`fixtures/m4_proxy.py`) runs in M4's network namespace. The Builder and the settlement worker use it as `M4_PRIVATE_URL` (`127.0.0.1:8082`), so a stage can refuse their connections (the listener is unreachable) or let one request through and drop its answer (a lost response), matched by method and path. It logs every request with its `operation_ref` and M4's status, which the stages use to prove that a replay resent the same ref.
- Reconcile only leases receipts whose `next_attempt_at` has passed (one minute after a first transient failure). The stages fast-forward that one column instead of sleeping. Apart from the seed's app rows, which stand in for the dashboard, it is the harness's only direct write to the Builder's database.
- The settlement sweep keeps its default ten-minute `SETTLEMENT_RECONCILE_MIN_AGE`, so it never races live events. The worker runs it every two seconds, and a stage releases one invoice to it by backdating that invoice's `updatedAt` in the OpenMeter fixture.

## Fixture boundaries

The pinned go-livepeer image omits the USD fee from its authorization state and accounting event. The fixture therefore verifies that binary's real wallet signature, then supplies the explicit fee-bearing callback and ticket event at Batteries' documented protocol boundary. The debit, Kafka replay, ledger reads and settlement operations run in the actual services. [Signer payment state](https://github.com/livepeer/go-livepeer/blob/4c0796460277e6db069fb9131891ab9f3401aa78/server/remote_signer.go) · [Batteries authorization](https://github.com/livepeer/clearinghouse-batteries/blob/03bc9fb5e15b073e68986ec0261e68d7ecd9598b/internal/store/auth.go)

The OpenMeter fixture implements customer reads, invoice reads and lists, and the draft, issuing and payment-status Custom Invoicing hooks used here. The Builder runs without an OpenMeter client, so route registration reports `openmeter_grant_metadata: "skipped"` and the fixture loads each customer's `m4_grant_id` itself. The Stripe events pymthouse receives are built by the fixture from the route registered in PostgreSQL, the way Checkout pins them; Checkout itself (a Stripe API call) is not exercised.

## Services and ports

The Compose file publishes no host ports. Ports below are reachable from inside the project unless marked loopback. Builder, worker, the M4 proxy and the fixture share the M4 network namespace to reach the private admin listener. Geth, signer and Kafka TLS share the Batteries network namespace.

| Service | Internal address | Purpose |
| --- | --- | --- |
| `batteries` | `batteries:8080` webhook, `:8081` management, `:9094` metrics, loopback `:9092` Kafka | Authorizes the actor, consumes signed tickets and maintains the wholesale ledger in SQLite. |
| `kafka-tls` | `batteries:9093` | TLS front end for the embedded broker. The signer and test producer authenticate with SASL/PLAIN. |
| `signer-wallet` | Offline one-shot CLI | Geth creates the signer's wallet in the run's `signer-data` volume with the generated password before go-livepeer starts. The signer unlocks this keystore with its mounted password file. |
| `geth` | `batteries:8545` RPC, `:8546` WebSocket | The Livepeer confluence test image contains a private dev chain with the protocol contracts. The fixture discovers its controller from its initialization log. |
| `signer` | `batteries:8937`, CLI on loopback `:7935` | Stock go-livepeer remote signer using a newly created local wallet and the Batteries authorization webhook. |
| `m4` | `m4:8080` public tenant API, loopback `:8081` private admin API | Tenant onboarding, allocations and funding using Batteries. Both listeners are private to this stack. |
| `m4-proxy` | loopback `:8082` to M4 `:8081`, control on loopback `:8083` | Fault-injecting proxy the bridges use to reach M4. |
| `postgres` | `postgres:5432` | Builder migrations, app and clients, payment routes and durable prepaid receipts. |
| `builder` | `m4:3001` | Real Next.js app: signed `/webhooks/stripe/sandbox`, the M2M route API, `/api/internal/clearinghouse/reconcile` and the operator scripts. |
| `redpanda` | `redpanda:9092`, admin `:9644` | Kafka transport for settlement's Stripe, OpenMeter and dead-letter topics. |
| `topics` | One-shot CLI | Runs `settlementctl topics ensure` before processing. |
| `redis` | `redis:6379` | Settlement's idempotency and retry state. |
| `producer` | `producer:8080` | Validates signed Stripe and Standard Webhooks inputs and hands them to settlement Kafka. |
| `worker` | `m4:8181` | Consumes the producer events, drives the invoice hooks, applies the grant refill and runs the sweep. The fixture reads its processed, duplicate, dead-letter, refill and sweep counters. |
| `stripefake` | `stripefake:12111` | Settlement's local Stripe implementation. The test explicitly delivers signed events so it can control replay order. |
| `openmeter` | `openmeter:8888` | In-memory Custom Invoicing fixture. It also serves an empty runner discovery list at `/discovery` for the M4 clearinghouse. |
| `fixture` | One-shot commands in the M4 namespace | `fixtures/flow.py <action>`: seeds M4, drives the webhooks, verifies the signature and checks ledger and receipt state. |
| `delivery-worker` | One-shot embedded work engine in the M4 namespace (`--with-delivery-credit` only) | Uses the M4 engine package, a local runner fixture and the actual tenant funding and usage APIs to test failed-job credits. |

## Layout

| Path | Role |
| --- | --- |
| `run.py` | CLI: test mode, or `--dev`. |
| `project.py` | Source checkouts, the run directory, core bring-up, re-attaching to a kept run, teardown. Shared by both modes. |
| `devmode.py`, `dev.py` | Dev mode's seed and foreground loop; commands against a running dev project. |
| `stripe_plane.py` | Dev mode's real Stripe test mode: key checks, the demo connected account, `stripe listen`. |
| `provider_env.py` | `--pymthouse-env`: the Turnkey and OpenMeter settings taken from a PymtHouse env file, and nothing else. |
| `compose.dev.yaml`, `builder-scripts/` | Dev mode's Compose layer (ports, `edge` network, work engine, livepeer profile) and the Connect status sync script it mounts into PymtHouse. |
| `credentials.py` | Per-run secrets and service env files, including the M2M client's PBKDF2 secret hash. |
| `stack.py` | Host-side Compose handle: fixture actions, SQL, Builder scripts, stopping and starting services. |
| `stages.py` | The ordered stages, composing fixture actions with operator steps on the host. |
| `fixtures/` | In-network code: `m4.py`, `pymthouse.py` and `settlement.py` clients; `prepaid.py`, `invoice.py`, `usage.py` and `seed.py` stages; `dev.py` dev-mode actions; `m4_proxy.py` and `openmeter.py` servers. |

## Environment

`run.py` supplies every value below. Generated credentials and the fixture CA are confined to the ignored run directory. The Docker daemon and Git use the developer's normal local configuration for pulling public images and source.

| Consumer | Variables and meaning |
| --- | --- |
| Compose | `HARNESS_DIR`, `RUN_DIR` locate the harness and generated service files. `BUILDER_SRC`, `SETTLEMENT_SRC`, `M4_SRC`, `BATTERIES_SRC` select build contexts. `BUILDER_TAG`, `SETTLEMENT_TAG`, `M4_TAG` label local images. `COMPOSE_DISABLE_ENV_FILE=1` prevents loading a developer's default Compose environment. |
| Batteries / Kafka TLS | `batteries.toml` configures the listeners, ledger and topic. Generated `batteries-creds.toml` holds separate grant-management, allocation-management, signer-webhook, accounting-reader and Kafka-producer credentials. The TLS relay reads its generated certificate and key from mounted files. |
| M4 | `LPB_ROLE=clearinghouse`, `LPB_ENGINE_ID=e2e-clearinghouse`, `LPB_HTTP_PRIVATE_PORT=8081`, `LPB_BATTERIES_URL`, `LPB_SIGNER_URL`, `LPB_DISCOVERY_URL` and `LPB_DEFAULT_CURRENCY=USD` configure M4 and its endpoints. Generated `LPB_BATTERIES_TOKEN` and `LPB_BATTERIES_GRANTS_TOKEN` authorize their respective management operations. |
| Signer | `LOCAL_CONTROLLER` is discovered from the local Geth chain. `WEBHOOK_TOKEN` authenticates the signer to Batteries. `LP_KAFKAUSER` and `LP_KAFKAPASSWORD` authenticate publication; `SSL_CERT_FILE` trusts the local Kafka TLS issuer. |
| PostgreSQL | `POSTGRES_USER=e2e`, `POSTGRES_DB=e2e`, generated `POSTGRES_PASSWORD`. |
| Builder | `DATABASE_URL`, `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `AUTH_TOKEN_PEPPER` (also keys the M2M secret hash the seed stores), `NEXT_TELEMETRY_DISABLED=1`. `STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET` and `STRIPE_SANDBOX_WEBHOOK_SECRET` verify Connect and platform events. `M4_PRIVATE_URL` (the proxy) and `M4_ADMIN_TOKEN` are the only M4 settings. `CRON_SECRET` authorizes reconcile. |
| Settlement messaging | `SETTLEMENT_KAFKA_BROKERS`, `SETTLEMENT_KAFKA_TOPIC_STRIPE`, `SETTLEMENT_KAFKA_TOPIC_OPENMETER`, `SETTLEMENT_KAFKA_TOPIC_DLQ` and `SETTLEMENT_KAFKA_REQUIRED_ACKS=1` configure the isolated single-broker Redpanda. |
| Producer and stripefake | `SETTLEMENT_HTTP_ADDR` binds the producer. Generated `SETTLEMENT_STRIPE_WEBHOOK_SECRETS` and `SETTLEMENT_STRIPE_SANDBOX_WEBHOOK_SECRETS` belong to their respective routes. `SETTLEMENT_OPENMETER_WEBHOOK_SECRETS` verifies Standard Webhooks signatures. `SETTLEMENT_STRIPEFAKE_ADDR` binds stripefake; an empty `SETTLEMENT_STRIPE_WEBHOOK_URL` lets the fixture deliver and replay each event. |
| Settlement worker | `SETTLEMENT_KAFKA_CONSUMER_GROUP`, `SETTLEMENT_START_OFFSET=first`, `SETTLEMENT_METRICS_ADDR`, `SETTLEMENT_REDIS_URL`, `SETTLEMENT_OPENMETER_URL`, `SETTLEMENT_STRIPE_API_BASE` select the local services. `SETTLEMENT_STRIPE_SECRET_KEY` and `SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY` are fake-compatible generated test keys. `SETTLEMENT_STRIPE_CHARGE_MODEL` sets the default; each OpenMeter customer supplies its sandbox Connect routing and `m4_grant_id`. `SETTLEMENT_PAYMENT_BRIDGE=m4`, `M4_PRIVATE_URL` (the proxy) and `M4_ADMIN_TOKEN` enable the refill. `SETTLEMENT_MAX_ATTEMPTS=3`, `SETTLEMENT_RETRY_BASE_DELAY=200ms` and `SETTLEMENT_RETRY_MAX_DELAY=1s` shorten the retry budget; `SETTLEMENT_RECONCILE_INTERVAL=2s` runs the sweep often. |
| Embedded delivery worker | Only with `--with-delivery-credit`. The test calls the Python engine with `role=work`, `delivery_credit_back=True`, its own SQLite database, and a generated key. It uses the M4 tenant credential issued to each test tenant. `PYTHONPATH=/opt/e2e-python` supplies the fixture's Kafka client. |
