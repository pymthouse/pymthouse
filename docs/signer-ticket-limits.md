# What the remote signer enforces on tickets

How go-livepeer validates a payment request in remote-signer mode, and which flags apply there. Read this
before changing signer limits in `docker/signer-dmz/entrypoint.sh`.

## Source examined

| | |
| --- | --- |
| Pinned by | `docker/signer-dmz/Dockerfile` and `Dockerfile.signer`: image `livepeer/go-livepeer:0.9.3` |
| Source read | `livepeer/go-livepeer` tag `v0.9.3`, commit `773734d91e068a6ad9f870d16af97a27abea6216` |
| Newer versions | `server/remote_signer.go` and `pm/sender.go` are identical at `v0.9.4` (`597f882c`) and at `master` (`388d7491`, 2026-12-03) |

All line numbers below are for `773734d9`.

The pin is an image tag, not a commit. `LIVEPEER_COMMIT` is mentioned in a log line in `entrypoint.sh` but no
longer selects anything. The mapping from image tag to git tag is by name; the image itself was not inspected. A
`LIVEPEER_IMAGE` build variable set on the deployment would override the default.

## How a request is validated

`POST /generate-live-payment` (`server/remote_signer.go`, `GenerateLivePayment`) takes an `OrchestratorInfo` from the
caller. Price and ticket parameters both come from it.

| Order | Check | Where |
| --- | --- | --- |
| 1 | Signed state, if sent, is verified and must match the orchestrator address, app and job type | `remote_signer.go:417-450` |
| 2 | Sender nonce below 500, otherwise refresh the session | `remote_signer.go:513` |
| 3 | Ticket parameters for one ticket (table below) | `remote_signer.go:539`, `broadcast.go:1649` |
| 4 | Price per unit against the configured, request and initial session ceilings | `remote_signer.go:600` |
| 5 | At most 100 tickets in one payment | `remote_signer.go:629` |
| 6 | Ticket parameters again, for the whole batch, then signing | `remote_signer.go:645`, `pm/sender.go:135-170` |
| 7 | Auth webhook | `remote_signer.go:689` |

Ticket parameters are checked in `pm/sender.go:182-230`, `validateTicketParams`:

| Quantity | Rule | Set by |
| --- | --- | --- |
| Expected value of one ticket | `faceValue * winProb` at most `maxTicketEV` | `-maxTicketEV` (default 3e12 wei) |
| Expected value of the payment | ticket EV times ticket count at most `maxTotalEV` | `-maxTotalEV` (go-livepeer default 2e13 wei; `entrypoint.sh` passes 1e14) |
| Face value | at most `deposit / depositMultiplier` | `-depositMultiplier` (default 1) |
| Win probability | checked as part of expected value | |

`deposit` is the signer's current TicketBroker deposit, kept up to date from chain events
(`eth/watchers/senderwatcher.go`).

## Which flags apply in remote-signer mode

| Flag | Applies | Reference |
| --- | --- | --- |
| `-maxTicketEV` | Yes | `starter.go:1139-1165` |
| `-maxTotalEV` | Yes | `starter.go:1139-1165` |
| `-depositMultiplier` | Yes | `starter.go:1152-1165`, `pm/sender.go:224` |
| `-maxPricePerUnit`, `-maxPricePerCapability` | Yes, as a price ceiling. Unset means any price | `starter.go:1175-1195`, `remote_signer.go:600` |
| `-maxFaceValue` | **No.** It is read only with `-orchestrator`, and limits tickets received | `starter.go:1022`, `1131-1135`, `core/livepeernode.go:333` |
| `-orchAddr`, `-orchWebhookUrl`, `-orchBlocklist` | Discovery only. They shape `/discover-orchestrators`, not what is signed | `starter.go:1961-2017` |
| Recipient allowlist | Does not exist | |

## Credit and the auth webhook

- The signer has no notion of a customer balance. PymtHouse's webhook decides whether the identity may spend, and the
  charge is recorded afterwards from the `create_signed_ticket` usage event (`remote_signer.go:760`). Nothing is
  reserved before signing. That event is sent asynchronously and can be dropped if the queue is full
  (`remote_signer.go:759`).
- Payment state is held by the caller as a signed blob. The signer keeps no record of the states it issued.
- The webhook runs after the tickets are created and before they are returned. If it refuses, the caller gets nothing.
- A webhook answer may be reused until its `expiry`, for requests that carry the same state
  (`remote_signer.go:316`). PymtHouse caps that at `SIGNER_BALANCE_REAUTH_TTL_SECONDS` (default 60).

The webhook receives the caller's HTTP headers and the payment state (`remote_signer.go:155-169` and `211-214`):

| In the webhook body | Not in the webhook body |
| --- | --- |
| Orchestrator address (`OrchestratorInfo.address`), app, job type, initial price, session balance, nonce, sequence number, auth id | Ticket recipient (`TicketParams.recipient`), face value, win probability, ticket count, fee |

The `create_new_payment` monitoring event does carry the recipient, face value and win probability
(`server/segment_rpc.go:877-890`), so they can be watched after the fact.

## What this means for signer limits

| Limit | How it can be enforced |
| --- | --- |
| Face value, as a share of the deposit | Configuration: `-depositMultiplier` |
| Face value, as a fixed amount in wei | Needs a go-livepeer change: `-maxFaceValue` has to be read by the sender |
| Recipient allowlist | Needs a go-livepeer change. The rule has to be applied to the ticket recipient, which only the signer sees |
| Reservation before signing, or an in-flight limit per identity | In PymtHouse's webhook only while every request reaches it, that is, with no reuse of earlier answers. The webhook would also need the payment's fee, which it is not sent today |
