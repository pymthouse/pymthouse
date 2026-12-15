# ADR: prepaid receipts are carried on by events, not by a timer

Status: accepted (owner decision, 2026-12-07). Replaces `/api/internal/clearinghouse/reconcile` and the
`clearinghouse-reconcile.yml` workflow that called it.

## Context

A Stripe payment for M4 credit funds the app's grant, then the payer's allocation
(`src/lib/clearinghouse/prepaid-credit.ts`). The webhook runs that saga while Stripe waits. A step that fails
transiently parks the receipt in `retry_due` with a backoff, and a delivery that finds another one holding the
receipt's lease leaves it to that one.

Until now a sweep finished those receipts: the reconcile route leased due receipts and replayed the saga, and
a GitHub Actions schedule called it. GitHub ran that schedule every six to eight hours, not every five minutes,
so a paid credit could wait hours, and a sweep hides a dropped step until it next runs.

App moves and their users' balance moves no longer need a sweep: they are operator runs
(`scripts/clearinghouse-move-apps.ts`, `scripts/clearinghouse-move-builders.ts`).

The settlement service (`pymthouse/settlement`) already runs Kafka for Stripe and OpenMeter invoices. Its
producer answers `POST /requests/pymthouse` (settlement #12) only once Kafka has the request, publishing it to
`pymthouse.commands.v1` with the command's `key` as partition key.

## Decision

Each step after the webhook runs because a message arrived. The database stays the source of truth: a command
is a nudge, never the state. Its handler loads the receipt, runs one step through the saga, and decides what
follows.

### Topics (on the settlement Kafka)

| Topic | Written by | Contents |
| --- | --- | --- |
| `pymthouse.commands.v1` | the settlement producer | commands from PymtHouse |
| `pymthouse.commands.delay.1m.v1`, `.15m.v1`, `.1h.v1` | the worker | the same commands, due after a fixed delay |
| `pymthouse.commands.dlq.v1` | the worker | commands that cannot be handled |

A command is JSON: `{ "id", "type", "key", "subject" }`. The only type is `receipt.advance`, whose subject is
the receipt key (`livemode`, `stripeAccountId`, `paymentIntentId`) and whose `key` is
`receipt:<live|sbx>:<account>:<pi>`, so every command about one payment lands in one partition.

Each delay topic holds one fixed delay, so a partition's messages are in due order. The worker sets
`pymthouse-due-at` on each, and a consumer that finds a partition's head not yet due pauses that partition
until it is, without blocking anything behind it in other partitions or topics. A wait longer than an hour
hops again when it arrives: its handler re-reads the receipt, so arriving early does no harm.

### Producers

- **The Stripe webhook** (on Vercel, which cannot reach Railway's private network). When the saga leaves a
  receipt in progress or in `retry_due`, it posts the command to the settlement producer with
  `SETTLEMENT_COMMAND_URL` and `SETTLEMENT_COMMAND_SECRET`. If the post fails, the webhook answers 500 and
  Stripe redelivers. Every write before the post is idempotent, so no outbox or relay is needed.
- **An operator release** (`scripts/clearinghouse-release-receipt.ts`) posts the released receipt's command
  the same way.
- **The worker** publishes its delays, retries and dead letters straight to Kafka, before it commits the
  offset of the message it handled. A crash between the two redelivers that message, and its handler repeats
  an idempotent step.

### The worker

A long-running Node service built from this repo: `src/worker/` and `deploy/worker/`. It runs on Railway next
to the settlement Kafka, consuming the command topic and the delay topics as group `pymthouse-worker`. It
creates its delay topics and DLQ if they are missing.

- **Plumbing** (`src/lib/events/delivery.ts`, `process.ts`, `src/worker/`) knows Kafka, delays, retries
  and the DLQ, and nothing about money.
- **Handlers** (`src/lib/events/handlers.ts`) know the saga, and nothing about Kafka. A handler answers `done`
  or `later(at)`, or throws.
- **Receipts:**
  - a settled receipt (`completed`, `needs_operator`, `held`) or a missing one is done;
  - a lease held by another delivery waits for it to run out;
  - a `retry_due` receipt waits for its `next_attempt_at`;
  - otherwise the handler claims the receipt and advances it;
  - one that is still in progress afterwards is looked at again a minute later.
- **Failures:** a handler that throws is retried through the delay topics (1m, 1m, 1m, 15m, 15m, 1h, 1h).
  On the eighth failure the command goes to the DLQ and is logged with its key.
- **Parked receipts:** `needs_operator` and `held` stay for a person, as before.

### Recovery

`scripts/clearinghouse-advance-receipts.ts` lists the receipts not settled and, with `--apply`, publishes a
command for each. Run it once when the worker first starts on an environment, for receipts written before it,
and to recover receipts whose command was lost (the DLQ, or a broker that lost its disk).

### What goes

- The `/api/internal/clearinghouse/reconcile` route, `reconcile.ts`, the store's `leaseDue`, the `CRON_SECRET`
  bearer check, and `clearinghouse-reconcile.yml`.
- The five-minute grace period that kept the sweep from racing the webhook: the lease does that.

## Consequences

- **Staging and production** each need the worker service and the settlement producer's command endpoint.
  Until the worker runs on an environment, its receipts wait (the webhook still publishes their commands).
  Run the recovery script there once it starts.
- **Cross-region calls.** Production's Kafka and worker run in `europe-west4`, and the database is in the US,
  so each step costs a few cross-region round trips. Volumes are small.
- **Durability.** One broker (replication factor 1) with a volume: a lost disk loses the commands in flight.
  Their state stays in the database, and the recovery script publishes them again.
- **The e2e harness** builds PymtHouse from a pinned commit (`e2e/sources.json`); it moves to the worker when
  that pin moves past this change.
- **Settlement's own reconcile sweep** for OpenMeter invoices is unchanged. It is a separate decision.
