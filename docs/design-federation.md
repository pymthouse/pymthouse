# Design: PymtHouse federation — the clearinghouse, the clients, and one issuer

Status: design only. No implementation in this document. Captures the architecture Elite
described on the call of 30 December 2026.

Revision 2 (same date) corrects the first draft against the code in `pymthouse` and
`livepeer-builder-core`:

- PymtHouse takes the payments; the clearinghouse keeps the ledger (§1).
- The issuer protects PymtHouse's own payments API, in front of the engine, because the engine
  does not accept tokens in its clearinghouse role (§3).
- An app credential reaches its own app's tenants through that API, never the engine's admin
  API (§5).
- The engine's payment-events proposal carries usage, not funding notices (§6).
- PymtHouse serves the `livepeer` app's card-payments contract for a shared clearinghouse (§5.1).
- Credential scoping is a staged path, not per-tenant keys held by PymtHouse (§7).

Companion documents:

- [design-management-ui.md](design-management-ui.md): the human surface over the same money
  structure. This document is the machine surface.
- [adr-resource-server.md](adr-resource-server.md) and pull request 707: the issuer-protected
  API layer both surfaces stand on.
- [adr-app-tenants.md](adr-app-tenants.md): the money rules both obey.

## 1. Who does what

Four parties, each with one job:

| Party | Job | Authority over |
| --- | --- | --- |
| **PymtHouse** | Takes payments (Stripe), records them, funds the clearinghouse by command; issues identities and tokens | Payments received, identity |
| **Clearinghouse** (BuilderCore in its clearinghouse role, over the payment provider) | Keeps grants and allocations; authorizes each signing against an allocation's balance | Money held and spent |
| **Worker** (BuilderCore in its work role) | Runs jobs, spending from the allocations it is given | Its jobs |
| **Clients** (BuilderCore deployments, the Instant Worker Gateway, the Inference Gateway, enterprise apps) | Serve their own users; pay and read through PymtHouse | Their own usage records |

How a payment becomes spendable today:

```text
customer ──pays──▶ Stripe ──webhook──▶ PymtHouse (receipt, prepaid saga)
                                          │  fund grant, fund allocation (idempotent commands)
                                          ▼
                                     Clearinghouse ◀──authorize each signing── Worker
```

The worker is not told that a payment arrived. It does not need to be: the clearinghouse checks
the allocation's balance when the worker asks to sign. A notice is an optimisation, not a
correctness requirement (§6).

## 2. Funding structure: tenants, grants, actors

- A **tenant** is one plane (live or sandbox) of one app (`app_clearinghouse_tenants`, key
  `(app_id, livemode)`), and holds one grant.
- An **actor** is a payer in that tenant: a user of the app, `eu_{end_users.id}`. A builder is
  a user of the platform default app, with one allocation there.
- An **allocation** is an actor's share of the grant. A new allocation is always made through
  the owner's worker; money is added to it by PymtHouse.

The management UI administers this structure ([design-management-ui.md](design-management-ui.md)
§4). The federation gives clients the same structure, narrowed to their own app.

## 3. The issuer-protected payments API

**Requirement.** The clearinghouse's management surface should be protected by the same JWT
issuer PymtHouse already runs, so it looks and behaves like a real merchant payments API.

**Constraint.** The engine refuses to start with token authentication in its clearinghouse role
(`livepeer-builder-core` `docs/contracts/access.md`, decision D85 point 2): whoever runs the
identity provider could otherwise make themselves an admin of every tenant and its funding. The
clearinghouse takes its own keys only.

**Design: PymtHouse's API is the protected surface; the engine stays behind it.**

```text
client ──token (PymtHouse issuer, payments audience)──▶ PymtHouse payments API
                                                          │ authorize: which app, which plane
                                                          ▼
                                             read library keyed by (app, plane)
                                                │                     │
                                          m4-client             worker admin port
                                       (clearinghouse)             (allotment)
```

- **One issuer.** The token is an OAuth 2.0 access token from PymtHouse's issuer, verified by
  the single resource-server module pull request 707 introduces: `typ: at+jwt` (RFC 9068), a
  resource audience (RFC 8707), required `exp`/`iat`/`jti`, a lifetime cap, and a 401 with a
  `WWW-Authenticate` challenge (RFC 6750) as distinct from a 503.
- **One library, two surfaces.** The reads and actions are the functions the management UI
  uses, keyed by `(appId, plane)`. The UI calls them from server components behind a session;
  the payments API calls them from routes behind a token. Neither surface holds logic the other
  lacks.
- **The engine credential never leaves the server.** Clients hold PymtHouse tokens. Only
  PymtHouse's two ports hold engine credentials
  ([design-management-ui.md](design-management-ui.md) §2).

This is what "consistent with a real merchant payments builder API" means in practice: the
caller sees an issuer, scopes and an audience, and never an engine key.

## 4. The shared-issuer client model

BuilderCore deployments, the Instant Worker Gateway and the Inference Gateway are **clients of
PymtHouse**. They share its issuer on the payment side.

| Side | Identity | Who | State |
| --- | --- | --- | --- |
| Payment side (money, invoices, usage reads) | PymtHouse's issuer | PymtHouse and every client that touches money | Routes exist; the verifier is pull request 707 |
| Worker side on the platform worker | PymtHouse's issuer, through router tokens | Apps served by the platform worker | Built (`mint-router-token.ts`) |
| Worker side on an enterprise's own engine | The enterprise's own issuer | Enterprise apps that run their own workers | The engine supports it; PymtHouse does not yet register such a worker |

Router tokens are the existing example of the pattern: `sub` is the actor, `tenant_id` the
tenant, the audience is the worker's (RFC 8707 `resource`), and the engine verifies them as a
resource server.

**PymtHouse as an example for others.** An enterprise can run its own engine in the work role
with its own issuer (`LPB_JWT_ISSUER`); that half needs nothing from PymtHouse's issuer. What it
still needs from the payment side is a tenant and its allocations, which today only the platform
worker kind can be registered for (`src/lib/workers/types.ts`). Registering an enterprise's
worker is open (§10).

## 5. What an app credential may do

The payment side federates through the **M2M app credential** PymtHouse already issues,
exchanged at the token endpoint for an access token.

| Capability | Route today (under `/api/v1/apps/{id}`) | Note |
| --- | --- | --- |
| Start a checkout for a user | `billing/checkout`, `billing/wallet/top-up` | The payment pins tenant, actor and allocation in its metadata |
| Fund the app's sandbox grant | `billing/sandbox-grant/top-up` | Owner session today |
| Read invoices | `billing/invoices`, `users/{externalUserId}/invoices` | Clearinghouse apps produce invoices only after the management UI's invoice change |
| Read usage and balance | `usage`, `usage/balance`, `me/usage` | |

Rules:

- **Confined to its own app.** A credential reaches the tenants of the app it was issued for,
  on the plane the request names, and nothing else. It never reaches the engine's admin API, the
  tenant list, the wallet report, another app's tenant, or builder credits.
- **Reads first.** The federation's first slice is read-only: grant, payers and balances,
  payment history, invoices, usage.
- **Checkout is the only way to add money.** A client starts a checkout; the customer pays;
  PymtHouse funds. No client credential funds a grant or an allocation directly.
- **Which routes accept an app credential today is not yet inventoried** (§10). Some of the
  routes above are session-only.

### 5.1 The card-payments contract (the reference client)

The `livepeer` app now ships the single-clearinghouse form of this design: a small service,
`apps/card-payments`, that runs beside a clearinghouse, holds a Stripe key and a clearinghouse
admin key, and adds a payment once under a reference made from Stripe's payment id
(`docs/card-payments.md` there; its crediting and retry logic is reworked from PymtHouse's). An
instance points at it with `CARD_PAYMENTS_URL` (its owner pays the clearinghouse) or
`CUSTOMER_PAYMENTS_URL` (its customers pay the instance).

Its limits are the reason PymtHouse takes this over for a clearinghouse with many instances:

| The reference service | PymtHouse |
| --- | --- |
| One Stripe account. Customers may pay only where that account is the instance's own (`CUSTOMERS_PAY=1`); on a shared clearinghouse "the money would go to the wrong people" (its issue 183) | A Connected Account per app, already built (merchant Connect), so each instance's customers pay that instance |
| One row per payment, no history view | Receipts, payment history, invoices ([design-management-ui.md](design-management-ui.md)) |
| Identity is the instance's engine key | The issuer, and the same engine-key identity for instances that have no PymtHouse app credential |

**Design: PymtHouse serves the same contract**, so an instance changes one address and nothing
else:

```text
GET  /v1/card-payments            limits, and whether payments are test payments
POST /v1/card-payments            {amount, return_url, request_ref, customer?}  →  a checkout
GET  /v1/card-payments/{cs_…}     its state; adds the payment if it is paid
```

Rules carried over from the reference, each of which PymtHouse must keep:

- **Nobody names a tenant.** The caller presents its engine reader key; PymtHouse asks the
  engine which tenant the key belongs to (`GET /v1/clearinghouse/grant`) and maps that tenant
  to its app (`app_clearinghouse_tenants`). A tenant PymtHouse does not know is refused.
- **Selling to a customer needs the tenant's admin key**, never the reader key, because it
  gives away the tenant's funds; and never more than the funds cover (409 `not_covered`,
  nothing charged).
- **The amount and the tenant are read from Stripe**, never from the browser or the message.
- **`request_ref` makes a repeated request the same checkout.**

What it costs: an instance's engine key passes through PymtHouse on each request. The key is
used for one lookup and never stored. An issuer token (§3) is the better credential where the
client has one; the engine key is what lets an existing instance federate without becoming a
PymtHouse app first.

**Refunds and disputes.** The reference follows Stripe: a refund or a lost dispute takes the
same share of credit back, by ending the customer's allocation and allotting what they keep
again, because the clearinghouse cannot take part of a balance back (engine request R16 in that
repository). PymtHouse's designs keep refunds out of scope. Taking this contract over means that
decision has to be revisited for customers' payments (§10): the reference's method needs a
revoke and a new allotment, which in PymtHouse belong to the worker.

## 6. Usage data and events

**Ownership.** A client's usage is the client's record first. The clearinghouse is the authority
on money (grants, allocations, what was charged); a client is the authority on its own usage.
The two books stay separate.

**Reading usage.** Two paths exist: PymtHouse's usage routes (§5), and the engine's tenant usage
feed (`GET …/usage`, paged, oldest first).

**Pushing usage.** The engine's payment-events proposal (D90, branch
`tasks/upstream/payment-webhook-proposal` in `livepeer-builder-core`, awaiting review) defines
one signed envelope for asynchronous events:

```text
{contract_version, event_id, processor, type, occurred_at, resource_ref, data}
```

What it gives the federation, and what it does not:

- **It carries usage.** The first event family is `usage.*`: usage rows the payment provider has
  settled. A work engine may read them in place of polling. Its plan includes a PymtHouse
  consumer mapping, which is the concrete form of "options to push".
- **It is inbound only at first.** The engine receives events (`POST /v1/events`). An engine
  that pushes events to others is deferred work in that proposal.
- **It does not carry funding notices.** Nothing in it tells a worker that a payment arrived.
  If workers should learn sooner than their next balance read, a funding event type is a small
  addition to its catalog, to be proposed there.
- **An event is never the source of truth.** Receivers de-duplicate on `(processor, event_id)`
  and fetch state from the API. So **funding stays a command**: PymtHouse's saga calls the
  clearinghouse with an operation reference, and a repeat is answered from its record.

## 7. Credential scoping

PymtHouse holds one clearinghouse admin key today. The path to narrowing it, in order:

| Step | What changes | Needs |
| --- | --- | --- |
| 0. Today | One admin key, server-side, private listener only. The API surface in front of it is issuer-protected (§3) | Pull request 707 |
| 1. Tenant-scoped tokens through the worker | For reads and in-tenant changes, PymtHouse mints a short-lived token naming the tenant and a role (`auditor` or `tenant_admin`), with a management audience, and calls the worker, which already holds the tenant's admin key | Confirming a worker serving several tenants exposes those routes per token tenant |
| 2. Issuer bound to tenants at the clearinghouse | The clearinghouse records which issuer onboarded a tenant and accepts that issuer's tokens for those tenants only, for `auditor` and `tenant_admin`. `clearinghouse_admin` stays key-only | An engine change, amending D85 point 2 |

After step 1 the admin key is used only for what nothing else can do: onboarding a tenant,
funding a grant, issuing a tenant admin key, the tenant list and the wallet report.

Not chosen: PymtHouse storing an admin or auditor key per tenant. It adds a secret per tenant
and does not stop a wrong-tenant request, since the server still picks the key.

## 8. How the work in flight relates

| Work | Depends on | Unblocks |
| --- | --- | --- |
| Pull request 707 (resource server) | Rebase onto `main`; a distinct resource identifier (`BUILDER_API_RESOURCE`) and the audience cutoff (`RESOURCE_SERVER_ALLOW_ISSUER_AUD=0`) | Every token-protected route here; the management UI's mutating routes |
| Management UI, read-only slice | Nothing here | The shared read library |
| Payments API over the read library (§3, §5) | 707; the read library | Clients reading their own money |
| Management UI mutations | 707 | Operator actions |
| Payment events (D90) | The engine owner's review | Usage push (§6) |
| Tenant-scoped tokens (§7 step 1) | 707's audience separation; open question 9 | Retiring the admin key from read paths |
| Issuer binding (§7 step 2) | An engine decision | Token-protected clearinghouse; enterprise issuers on one clearinghouse |
| The card-payments contract (§5.1) | The read library; the prepaid saga; a decision on refunds | `livepeer` instances on a shared clearinghouse paying and selling through PymtHouse |
| Inference Gateway router surface (`HANDOVER-inference-gateway-router.md`) | The app credential (§5) | The first federated client |

Until 707's resource identifier is distinct from the issuer and the cutoff is flipped, a token
minted for any PymtHouse consumer is accepted on every surface, so a separate payments or
management audience protects nothing yet.

## 9. Design decisions and trade-offs

| Decision | Why | Cost |
| --- | --- | --- |
| The issuer protects PymtHouse's API, not the engine's | The engine refuses tokens in the clearinghouse role, by design | Every client request passes through PymtHouse |
| One read library behind the UI and the API | One place for tenant confinement and for the money rules | The library's shape is a contract two surfaces depend on |
| An app credential is confined to its own app | A leaked client credential exposes one app's money data | Cross-app reporting is an admin function only |
| PymtHouse serves the reference card-payments contract instead of a new one | An existing instance federates by changing an address; the contract's rules are already tested there | An engine key transits PymtHouse; two credential forms to maintain |
| Funding is a command; events only notify | A command with an operation reference is safe to retry; an event's data may be stale | Workers learn of funding by reading, unless a funding event is added |
| No per-tenant keys held by PymtHouse | More secrets, no added protection | Narrowing waits for token-scoped tenancy |
| Usage stays the client's record | Clients keep their own books | Reconciling usage against charges is a comparison, not a single source |

## 10. Open questions

1. **Inventory of credentials per route.** Which routes under `/api/v1/apps/{id}` accept an app
   credential today, and which are session-only. This sets the size of §5's work.
2. **The resource identifier.** One audience for the whole Builder and payments API, or a
   separate one for payments. Pull request 707 defaults it to the issuer.
3. **Checkout scope.** Which checkouts an app credential may start: a user's top-up is the clear
   case; the sandbox grant top-up is an owner's payment and may stay session-only.
4. **Worker-side delegation.** What registering an enterprise's own worker for its app's tenants
   requires: the worker kind, where the tenant admin key is delivered, and how ownership changes
   are handled ([adr-app-tenants.md](adr-app-tenants.md) refuses reassignment today).
5. **Usage push.** Whether PymtHouse consumes `usage.*` events, exposes them onward to clients,
   or both, and which the Inference Gateway needs first.
6. **A funding event type** in the payment-events catalog: wanted, or is the balance read
   enough.
7. **Refunds and disputes for customers' payments.** The reference contract takes credit back;
   PymtHouse records no refund. Either adopt the reference's method through the worker, wait
   for partial take-back in the clearinghouse (R16), or serve the contract without it and say
   so.
8. **Coverage.** The reference refuses a sale the tenant's funds do not cover, and for a
   customer's payment checks the wallet too. PymtHouse's prepaid saga has the sandbox form of
   this (`sandbox_funds_short`); whether live sales get the same check is tied to the deferred
   coverage limit in [design-management-ui.md](design-management-ui.md) §10.
9. **Step 1 of §7:** whether the platform worker serves management routes for each tenant a
   token names.

## 11. Implementation tasks

In order. Tasks 1 to 3 are prerequisites shared with the management UI.

1. **Land pull request 707.** Rebase, merge, then choose the resource identifier and schedule
   the audience cutoff.
2. **Build the read library** keyed by `(appId, plane)`
   ([design-management-ui.md](design-management-ui.md), tasks 1 and 2).
3. **Inventory the app routes** by accepted credential (open question 1).
4. **Payments API reads** over the library for app credentials: grant, payers and balances,
   payment history, invoices; confinement to the credential's app tested for every route.
5. **Checkout by app credential** for a user's top-up, after open question 3.
6. **The card-payments contract** (§5.1): the three routes over the existing checkout and
   saga, engine-key identity, and Connect for an instance's customers; after open questions 7
   and 8.
7. **Usage push**, after the payment-events proposal is locked and open question 5 is settled.
8. **Tenant-scoped tokens through the worker** (§7 step 1), after open question 9.
9. **Propose issuer binding** to the engine (§7 step 2).
10. **Enterprise worker registration**, after open question 4.
