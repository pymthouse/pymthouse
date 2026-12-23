# What the signer enforces on tickets

How PymtHouse's livepeer/node signer validates a payment request, which settings apply, and what the clearinghouse
decides. Read this before changing signer limits in `deploy/builder/signer`.

## Source examined

| Component | Pinned in | Ref |
| --- | --- | --- |
| Signer: livepeer/node, token-pricing fork | `deploy/builder/signer/Dockerfile`, `NODE_REF` | `eliteprox/node` `2848483102dfb28907dcefcde3138f2cb1d5bad3` |
| Clearinghouse Batteries v0.0.3 | `deploy/builder/batteries/Dockerfile`, `BATTERIES_REF` | `livepeer/clearinghouse-batteries` `03bc9fb5e15b073e68986ec0261e68d7ecd9598b` |
| builder-core | `config/railway/stack.json`, `builderCore.ref` | `pymthouse/livepeer-builder-core` `134f2c8abff93290fc09a43d1e4036608481ddc2` |

Line numbers are for those commits. The signer image also applies `node-funding.patch`, which adds the TicketBroker
funding routes and does not touch payment validation, but shifts later lines in `signer/app.go` and
`signer/service.go`.

## How a payment is validated

`POST /generate-live-payment` (`signer/service.go`, `generate`) takes the orchestrator's payment parameters from the
caller. Price and ticket parameters both come from them.

| Order | Check | Where |
| --- | --- | --- |
| 1 | Payment type is `live`, `fixed` or `tokens`; the parameters are complete and not about to expire | `service.go:421-455` |
| 2 | Price within the caller's `maxPrice` and the signer's USD ceilings | `service.go:456-479`, `price.go:80-121` |
| 3 | Signed state, if sent, is the signer's own and matches the recipient, app, type and manifest | `service.go:482-494` |
| 4 | Price not above the session's first price | `service.go:499-511` |
| 5 | A `live` payment covers at most one hour | `payment.go:92` |
| 6 | Ticket parameters for one ticket, against the current deposit and reserve | `payment.go:123-125` |
| 7 | At most 100 tickets, then ticket parameters again for the whole payment | `payment.go:136-147`, `pm/remotepayment.go:44` |
| 8 | The auth webhook approves | `service.go:542` |
| 9 | Tickets are signed, and the accounting event is stored before the payment is returned | `service.go:552-591` |

Tickets are signed only after the webhook approves.

The ticket parameters are checked by `PayerPolicy.Check` (`pm/payerpolicy.go:47-65`):

| Quantity | Rule | Signer setting | Value in our image |
| --- | --- | --- | --- |
| Expected value of one ticket | at most `MaxTicketEV` | `MaxTicketEV` | `SIGNER_MAX_TICKET_EV`, default 3e12 wei |
| Expected value of one payment | ticket EV times ticket count, at most `MaxBatchEV` | `MaxBatchEV` | `SIGNER_MAX_BATCH_EV`, default 1e14 wei |
| Face value | at most deposit divided by `DepositMultiplier` | `DepositMultiplier` | not set by `entrypoint.py`; livepeer/node's default is 1 |
| Win probability | above 0 and below 1; otherwise part of expected value | none | |

The deposit and reserve are read from the chain for each request (`payment.go:123`, `210-231`). The request is refused
if they cannot be read, are empty, or are about to be withdrawn.

## Settings that limit payments

| Setting | Limits | Value in our image |
| --- | --- | --- |
| `MaxHourlyPrice` | USD per hour of `live` work | `SIGNER_MAX_HOURLY_PRICE`, default 1,000,000 |
| `MaxFixedPrice` | USD per `fixed` request | `SIGNER_MAX_FIXED_PRICE`, default 1,000,000 |
| `MaxInputTokenPrice`, `MaxOutputTokenPrice`, `MaxTokenPayment` | Token rates, and USD in one `tokens` payment. Without them token payments are refused | `SIGNER_MAX_INPUT_TOKEN_PRICE` and so on, unset by default |
| `MaxTicketEV`, `MaxBatchEV`, `DepositMultiplier` | Ticket exposure, above | above |
| `Orchestrators`, `OrchestratorWebhook` | Discovery only: what `/discover-orchestrators` lists, not who can be paid | `SIGNER_DISCOVERY_URL` |

There is no setting for a fixed maximum face value and none for a list of allowed recipients (`signer/app.go:31-70`).

## Recipient checks

What each component checks about the recipient at the pinned commits:

- **Signer:** checks that the recipient is a nonzero address (`service.go:432-433`).
- **Batteries:** checks that the address is valid and that a session keeps the one it started with
  (`internal/store/auth.go:178-188`).
- **builder-core:** pays the runners its discovery source lists. An allowlist can wrap that source
  (builder-core `docs/design-docs/extending-the-engine.md`). It covers only the engine it is configured in, not other
  callers of the signer.

The signer takes the session's orchestrator address from the ticket recipient itself (`service.go:432`, `497`), and
sends that address to the webhook. So the webhook sees the address that will be paid.

## Credit

The signer keeps no balance. It asks Batteries (`POST /v1/signer/authorize`) before signing.

| | |
| --- | --- |
| **What the webhook is sent** | The caller's HTTP headers and the payment state: orchestrator address (the ticket recipient), app, payment type, fee in wei and USD, token counts, first price, session balance, nonce, sequence number, manifest, auth id (`signer/payment.go:46-69`, `auth.go:74-77`) |
| **What it is not sent** | Face value, win probability, ticket count |
| **What Batteries checks** | The allocation key is valid, the grant and allocation are active, the available balance covers this payment's fee, the session matches, and accounting is less than 60 seconds behind (`internal/store/auth.go:150-193`, `225-226`) |
| **How long an approval lasts** | One payment. Batteries never sets `expiry`, so the signer asks every time (`internal/store/auth.go:33-38`, `auth.go:63`) |
| **Reserved before signing?** | No. Batteries charges the fee when it reads the signing event (`internal/store/ingest.go:156-161`). Its API documentation says authorization does not reserve funds and that delayed accounting can overdraw an allocation (`API.md:203-204`). An overdraft marks the allocation exhausted |
| **Can a charge be lost?** | The event is written to a durable outbox before the payment is returned. If it cannot be stored, the payment is withheld (`service.go:575-588`) |

builder-core states the same limit: an allocation can be overdrawn while accounting catches up
(`docs/contracts/payments.md:1566`). Payment state is held by the caller, and the signer keeps no record of the states
it issued, so spending limits belong to Batteries.

## What this means for limits

| Limit | How to enforce it |
| --- | --- |
| Face value, as a share of the deposit | Configuration: `DepositMultiplier` |
| Face value, as a fixed amount | A livepeer/node change |
| Recipient allowlist for every payment | A livepeer/node change, or a Batteries change |
| Recipient allowlist for some funds only, such as promotional credit | A Batteries change: it knows the grant and is sent the recipient |
| No overdraft under parallel requests | A Batteries change: reserve the fee when it authorizes |

Batteries can also follow deposits and winning tickets on-chain (`--enable-onchain-listener`). Our image does not turn
it on.

## Legacy: the go-livepeer signer

`docker/signer-dmz` runs go-livepeer 0.9.3 and is being removed in favour of the signer above. Until then, for anyone
still operating it (commit `773734d91e068a6ad9f870d16af97a27abea6216`):

- `-maxTicketEV`, `-maxTotalEV` and `-depositMultiplier` apply. `-maxFaceValue` does not: it is read only with
  `-orchestrator`.
- Its webhook is PymtHouse's own `/webhooks/remote-signer`, not Batteries, and an approval may be reused for up to
  `SIGNER_BALANCE_REAUTH_TTL_SECONDS` (default 60).
