# ADR: one M4 tenant per app owner

Status: superseded on 2026-12-06 by [adr-app-tenants.md](adr-app-tenants.md): each app has its own tenant, and an owner pays for their own usage from one builder account.
Accepted by John on 2026-12-02. Its money rules are replaced there too.

## Decision

PymtHouse funds Livepeer network work through the M4 clearinghouse (builder-core and Batteries). Each **app
owner** has one M4 tenant (one grant) per Stripe plane: live and sandbox. It replaces one tenant per app per
plane (`developer_apps.m4_tenant_id_live` and `m4_tenant_id_sandbox`).

| Party | M4 actor | Allocation |
| --- | --- | --- |
| The owner | `owner-{users.id}` | Their own, in their tenant |
| Every user of the owner's apps, M2M-created ones included | `eu_{end_users.id}` | One each, in the owner's tenant for the app's plane |

- **Plane.** An app's plane is `app_billing_config.stripe_livemode`. A sandbox app's users draw on the
  owner's sandbox tenant.
- **Tenant creation.** Automatic, on an owner's first M4 need for a plane, with a $0 grant. PymtHouse registers
  the tenant's admin key with the router (`PUT /v1/served-tenants/{tenant_id}` on the builder-core work engine,
  D89) and does not keep it. A lost key is replaced by issuing a new one with the clearinghouse admin key.
- **The router picks the tenant from the caller's token.** Router tokens carry the tenant, the actor id,
  `client_id`, `external_user_id`, `billing_subject_key` for every payer, and the `jobs.*` scopes. The tenant
  is derived from the app's owner on the server, never from the caller's input.

## Money

Credit out never exceeds money in.

| Payment | What it credits |
| --- | --- |
| Owner top-up (platform Stripe key) | Stripe's net (after its fee) ÷ (1 + margin), to the owner's grant |
| Merchant end-user payment (Connect) | paid ÷ (markup × (1 + margin)), to the grant and then the user's allocation. The application fee collects that amount, so the platform receives what it credits |
| Sandbox payment | Nothing real. Sandbox tenants run on an allowance PymtHouse sponsors, about $1 per owner per month, for owners an admin approved |

- **Margin.** 2% by default, per owner, with a per-app override.
- **Markup.** A merchant app's markup multiplier on wholesale, set per app.
- **owner_rollup users.** A user's allocation is refilled from the owner's grant. Every refill counts against
  a budget of **$5 per user per month**, so the allocation is a real limit on that user's spend.
- **Displayed balance.** A user's balance is their allocation's available amount times their factor:
  (1 + margin) for rollup, markup × (1 + margin) for merchant. It is computed from the allocation, so it cannot
  drift.
- **Pinned at checkout.** The credit amount is pinned in Stripe metadata and on the receipt when the payment
  is created. A margin or markup changed later never changes a payment in flight, and the operation references
  derived from the PaymentIntent stay valid.
- **OpenMeter outages** fail open, as before.

## Slices

1. **Tenant per owner.** The owner tenant table, the backfill from the per-app columns, binding through the
   owner, and the onboarding saga with router registration. Moves no money.
2. **Automatic allotment.** Through the router (`POST /v1/served-tenants/{tenant}/actors/{actor}/allocation`),
   which keeps each allocation's key. A user's actor on their first top-up or router token, which also
   registers their payment route; the owner's actor on their first router token. A deterministic
   `operation_ref` per tenant and actor (`actor-allot:v1:{tenant}:{actor}`), so asking again answers the same
   allocation. Moves no money.
3. **Router tokens.** `client_credentials` with `resource=<the worker's audience>` from an `m4` app's M2M client,
   for a user (`external_user_id`) or the owner; or an RFC 8693 exchange of an app user's API key, for that
   user, with the same checks and token. The worker is the one that runs the owner's jobs
   (`src/lib/workers`): today the platform worker, configured by `ROUTER_*`. The actor is allotted first if it has none. Moves no money.
4. **Funding.** Net-based owner credit, the merchant conversion and application fee, the rollup budget, and
   the sandbox allowance.
5. **Displayed balances.**

## Consequences

- The router (builder-core work engine) must serve several tenants: builder-core D89, proposed to Mike, on
  `pymthouse/livepeer-builder-core` `feat/multi-tenant-work`.
- The per-app tenant columns stay readable for one release after the backfill, then go.
- Migration 0057 follows #631's 0056, which must merge first.
