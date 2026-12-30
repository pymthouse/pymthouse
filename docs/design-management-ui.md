# Design: PymtHouse management UI — tenants, money, and builder credits

Status: design only. No implementation in this document; every "would be" below is a proposal.
Date: 30 December 2026. Supersedes the earlier narrow "admin onboard button" plan.

Revision 3 (same date) is a correction pass after every claim was checked against the code in
`pymthouse`, `livepeer-builder-core` and `customer-service`. What changed from revision 2:

- The integration layer is two ports, not one: allotment belongs to the owner's worker (§2).
- "Manual allocation adjustment" is narrowed to what the engine and the money rules allow (§5.4).
- Credits are builder credits in the platform default tenant; an app tenant has none (§5.3).
- m4 top-ups will create invoices that carry the tenant; the derivation chain is dropped (§5.1).
- The customer-service console is frozen and not ported; it is not retired by this design (§8).
- Payment history needs indexes (§5.2); the payer list comes from PymtHouse's own table (§4.1).

Revision 2 removed refunds from scope and designed plane handling; both stand.

## 1. Scope and audiences

A management UI inside PymtHouse for the clearinghouse (M4) money model, serving two audiences:

1. **Admin view.** Platform operators see every app tenant: its grant, the allocations of its
   payers, Stripe top-up status, payment history, invoices, and held payments they can release.
   They also issue and read builder credits from the platform promo.
2. **Grant-owner view.** An app's owner, and the app's provider admins, see the same sections
   for their own app's tenants. The owner can also fund a sandbox user and pause an allocation
   (§5.4).

**The unit is `(app, plane)`.** A tenant funds exactly one plane of one app
(`app_clearinghouse_tenants`, [adr-app-tenants.md](adr-app-tenants.md)). Both views address a
tenant by app and plane, never by a bare tenant id from the browser.

The two views are one structure: the grant-owner view is the admin view narrowed to the apps the
user may see, built from the same server components (§4.2).

**Out of scope:**

- **Refunds.** They stay a manual Stripe-dashboard action, untracked. No refund state, table,
  route or UI is proposed.
- **Everything the customer-service console does for the OpenMeter era:** Owner Paid tiers,
  starter defaults, per-owner overrides, OpenMeter credit grants. These may be redesigned for
  top-up-first billing later; none is moved into this UI (§8).
- **Migration and move tooling** (`migrate`, `wallets/*`, `balance-move` admin routes).
- **Moving an app between planes.** The UI shows a plane; it does not change one (§4.3).

## 2. The integration layer (constraint)

**Every clearinghouse interaction runs server-side through one of two existing ports. The browser
holds the session cookie only.**

| Port | File | What it does | Runs as |
| --- | --- | --- | --- |
| `m4-client` | `src/lib/clearinghouse/m4-client.ts` | Onboard a tenant, read and fund a grant, read and fund an allocation, issue a tenant admin key | The clearinghouse admin (`M4_ADMIN_TOKEN`) on the private listener (`M4_PRIVATE_URL`) |
| Worker admin port | `src/lib/workers/types.ts` (`WorkerAdminPort`) | List served tenants, register a tenant, **allot** an actor's allocation | The owner's worker, reached through `registeredWorkerAdmin` (`app-tenants.ts`) |

`m4-client.ts` is the only file that reads `M4_PRIVATE_URL` or `M4_ADMIN_TOKEN` (verified by
grep, tests aside).

Current `M4Port` operations:

| Operation | Clearinghouse route | Used by |
| --- | --- | --- |
| `onboardTenant(name, ref)` | `POST /v1/clearinghouse/tenants` | `ensureAppTenant` |
| `getGrant(tenantId)` | `GET …/{t}/grant` | Prepaid saga, promo, `readOwnerGrants` |
| `fundGrant(tenantId, amount, ref)` | `POST …/{t}/grant/top-up` | Prepaid saga grant leg, promo funding |
| `fundAllocation(t, actor, expectedAllocId, amount, ref)` | `POST …/{t}/actors/{a}/allocation/top-up` | Prepaid saga allocation leg, promo draws |
| `getActor(tenantId, actorId)` | `GET …/{t}/actors/{a}/allocation` | Prepaid tenancy check, payer balance |
| `issueTenantAdminKey(tenantId, ref)` | `POST …/{t}/keys` | Worker registration |

Rules for this design:

- **A new allocation is always the worker's.** `allotEndUser` (`end-user-allocations.ts`) allots
  through the worker under a reference fixed by tenant and actor. An allocation the worker did
  not make cannot be taken over (`EndUserAlreadyAllotted`: "an operator must revoke it"). So
  `m4-client` never gains an allot operation, and the UI never allots.
- **New needs extend a port, never go around it.** This design adds two `m4-client` operations:
  pause and resume (§5.4) and the wallet report read (§4.1). Everything else uses existing operations or PymtHouse's own tables.
- **Secrets discipline is unchanged.** Records hold ids and refs, never tokens. No tenant admin
  key, admin token or private URL reaches the browser.
- **Results are classified, not thrown** (`applied`, `conflict`, `permanent`, `transient`). Views
  show an unreadable balance as unavailable, never as $0, as `readOwnerGrants` already does.

## 3. What exists today (verified in code)

### 3.1 Money path — PymtHouse

| Piece | File | What it is |
| --- | --- | --- |
| Tenant onboarding | `src/lib/clearinghouse/app-tenants.ts` | `ensureAppTenant`: onboard, record, register with the worker |
| Tenant table | `app_clearinghouse_tenants` | Primary key `(app_id, livemode)`; `tenant_id` unique; `router_registered_at`. No owner column: the owner is `developer_apps.owner_id` |
| Payment routes | `clearinghouse_payment_routes` | Per `(app, payer, plane)`: tenant, actor `eu_{end_users.id}`, allocation id. Owner-wallet rows have no actor or allocation |
| Prepaid receipts | `clearinghouse_prepaid_receipts` (`receipts.ts`, `prepaid-credit.ts`) | One row per captured PaymentIntent: payer, purpose, tenant, actor, allocation, amount, state (`received`, `grant_applied`, `completed`, `retry_due`, `needs_operator`, `held`). Indexed by primary key and `(state, next_attempt_at)` only |
| Stripe webhook | `src/app/webhooks/stripe/handle-post.ts`, `src/lib/stripe/clearinghouse-prepaid-webhook.ts` | Signed events into the prepaid saga; holds payments that fail tenancy checks |
| Reconcile | `src/lib/clearinghouse/reconcile.ts`, `/api/internal/clearinghouse/reconcile` | Finishes receipts Stripe will not redeliver |
| Operator release | `src/lib/clearinghouse/release-receipt.ts` | Releases a parked receipt. **Reached only from `scripts/clearinghouse-release-receipt.ts`; no route exists** |
| Platform grant and promo | `platform-grant.ts`, `platform-promo-ledger.ts` | The platform default app's grant; funds, starter credits, credits, migrations. `platform_promo_ledger` has a payer column and no tenant or app column |
| Checkout | `src/lib/stripe/topup-checkout*.ts`, `builder-topup-checkout.ts`, `merchant-connect-checkout.ts`, `src/lib/billing/sandbox-grant-top-up.ts` | Payment-mode Checkout Sessions. None sets `invoice_creation` |
| Payment metadata | `src/lib/clearinghouse/prepaid-metadata.ts` | Every m4 payment pins `m4_purpose`, `m4_payer_id`, `m4_tenant_id` and, for end users, `m4_actor_id` and `m4_allocation_id` |
| Owner grant read | `src/lib/balance/owner-grants.ts` (`readOwnerGrants`), `OwnerBillingView` | Already shows an owner each app's grant per plane on `/billing`, with a 4-second deadline per read |
| App access guard | `src/lib/provider-apps.ts` (`getAuthorizedProviderApp`) | Admits the app's owner, its provider admins (`isProviderAdmin`) and platform admins |
| Active plane | `app_billing_config.stripe_livemode` (`activateAppPlane`, `src/lib/merchant-profiles/app-link.ts`) | The plane an app currently bills on |

### 3.2 Money path — the engine (builderCore)

Routes under `/v1/clearinghouse` (`src/livepeer_builder/http/clearinghouse.py`):

- Admin: onboard and list tenants, grant top-up, tenant status, wallet report. Onboarding, the
  tenant list, tenant status and the grant read exist only while the tenant desk is on.
- Per tenant: grant, usage pages, actor list, allocation read, allot, allocation top-up, status,
  revoke, payment-key rotation, access keys.

Facts this design depends on:

- **An allocation can only grow, pause, or end.** Top-up adds. Status is `active` or `paused`
  (the provider also reports `exhausted` and `revoked`). Revoke ends the allocation once and
  returns everything unspent to the grant (`docs/references/batteries-api.md`). There is no
  partial decrease.
- **The actor list carries no balances.** `KnownActor` holds the allocation record; the amounts
  come from one provider read per actor (`GET …/allocation`). The list pages at 500, at most
  1000, and continues through a `Link: rel="next"` header (RFC 8288).
- **The tenant list is unpaged** and reads every grant the provider holds.
- **No refund or invoice concept exists** in the engine (zero matches in `src/`).

### 3.3 Invoices, credits and history

- **Invoices live in OpenMeter and Stripe, and only for the OpenMeter era.** Listing functions:
  `listTenantInvoices`, `listOwnerWalletInvoices`, `listAppUserInvoices`
  (`src/lib/openmeter/invoices.ts`), `listMerchantConnectInvoicesForAppUser`
  (`src/lib/merchant-profiles/billing-history.ts`), `listOwnerStripeInvoices`
  (`src/lib/stripe/owner-platform-invoices.ts`). An app on m4 creates no new invoices:
  subscriptions are disabled for m4 apps and its top-ups are Checkouts without
  `invoice_creation`.
- **Credits exist for builders only.** `POST /api/v1/admin/billing/owners/[userId]/grants` and
  `…/apps/[appId]/users/[externalUserId]/grants` draw platform promo into a builder's allocation
  in the platform default tenant (`drawPlatformPromo`). The app-user route answers 409
  `m4_balance_authority` for every m4 app except the platform default, and falls back to an
  OpenMeter grant for apps not on m4.
- **The console.** The [customer-service](customer-service-oidc.md) app is the only UI for these
  admin routes today. It calls `owners`, `owners/{id}`, both grants routes, `apps`, `apps/{id}`,
  `platform` and `owner-tiers`. `/admin/billing` in PymtHouse is a pointer page to it.
- **Payment history has no view.** The records are the receipts table and the promo ledger.
- **Refunds have no code path** and none is proposed.

## 4. Views

Reads are library functions keyed by `(appId, plane)`, called from server components. The library
is shared: the federation's payments API calls the same functions from token-protected routes
([design-federation.md](design-federation.md) §3), so it holds no session or page logic.
Authorization happens once, at the page or route, before any read. This UI adds routes only for
mutations.

### 4.1 Admin view

**Home: the tenant list** at `/admin/tenants`. Source: `app_clearinghouse_tenants` joined to
`developer_apps` and its owner. Each row: app, owner, plane, tenant id, worker-registered state,
balance authority, active plane. Paged and searchable in SQL. Grant balances are not on the list;
they load on the detail page, so the list costs no clearinghouse call.

**Tenant detail**, one plane at a time:

- **Grant.** `m4Client.getGrant`: total, unallocated, spent, allocated-unspent, status. Reuse the
  mapping in `owner-grant-view.ts`.
- **Payers and allocations.** Source: `clearinghouse_payment_routes` for the app and plane,
  paged. For the rows on screen, `m4Client.getActor` reads the balance, each under a deadline as
  `readOwnerGrants` does. This avoids listing actors at the engine, which returns no balances
  anyway, and keeps the page's cost bounded by its page size.
- **Payments.** The tenant's receipts with state and last error. A `held` or `needs_operator`
  receipt has a release action (§6).
- **Invoices** (§5.1) and **payment history** (§5.2).

**Platform default tenant.** The same detail page, plus the promo totals (`readPlatformGrant`)
and builder credits (§5.3).

**Wallet coverage panel**, on the platform default tenant's detail beside the promo totals.
Read-only. It shows the engine's wallet report (`GET /v1/clearinghouse/wallet`) as it is given:

- the TicketBroker deposit and reserve for each chain, in ETH, with the block they are confirmed
  through;
- the total of unspent grants for each currency;
- whether the signer answers.

The panel converts nothing and computes no margin, as the engine does not: the deposit is ETH,
grants are USD, and a person judges. The deposit trails the chain (64 confirmations by default),
and the list is empty while the provider's on-chain listener is off; the panel then says the
deposit is not followed, never zero. The route exists only when the provider reports escrow, so
an absent report is shown as unavailable.

**Reconciliation** against the engine (`GET /tenants`, `GET …/actors`) is optional and not needed
for any view. If added, it is an on-demand admin action that reports tenants or allocations one
side has and the other lacks.

### 4.2 Grant-owner view

A segment under `/apps/[id]`, guarded by `getAuthorizedProviderApp`: the owner, the app's
provider admins and platform admins may read. It renders the same components as the admin tenant
detail for that app and plane. `/billing` keeps its existing per-app grant summary and links to
it.

What the owner can do:

- Fund the app's sandbox grant: existing `POST /api/v1/apps/{id}/billing/sandbox-grant/top-up`.
- Fund a sandbox user from the grant's unallocated balance, and pause or resume an allocation
  (§5.4). Provider admins cannot.

What the owner cannot do, and why:

- **Revoke an allocation.** On live it would move a user's own payments back to the owner's
  grant; on either plane the worker could not allot that actor again without operator help.
- **Fund a live allocation.** On live the user pays; a live grant's unallocated balance stays
  near zero ([adr-app-tenants.md](adr-app-tenants.md), "The live user pays").
- **See or issue credits.** Credits do not exist in an app tenant (§5.3).

### 4.3 Plane handling (sandbox / live)

- **Default is the app's active plane**, `app_billing_config.stripe_livemode`. On the admin list
  each tenant row is already one plane.
- **The toggle changes the view, never the app.** It re-reads the other plane's tenant, routes,
  receipts and invoices. The plane is part of the URL. Changing an app's plane stays with
  `src/lib/merchant-profiles/plane-switch.ts`.
- **No mixing.** A table never blends sandbox and live rows.
- **Sandbox-grant funding crosses planes by design.** It is a live payment that funds the
  sandbox grant. It is shown on the plane it funds (`fundedLivemode`), marked as a live payment.
- **Plane scoping does not repair a rebind.** `scripts/clearinghouse-bind-app-tenant.ts` can bind
  a plane to a different tenant. Route and receipt rows written before then still name the
  former tenant. The views key on `(app, plane)` and show such rows with their own tenant id,
  flagged when it differs from the bound one.

## 5. Sections

### 5.1 Invoices

**Decision: m4 top-ups create invoices that carry the tenant.** The Checkout Sessions PymtHouse
creates for m4 payments set `invoice_creation`, and the invoice carries the same pinned metadata
the PaymentIntent already does (`m4PrepaidMetadata`). The tenant of an invoice is then read from
the invoice, written at the moment the payment was created. Revision 2's derivation chain
(invoice → payer → allocation → grant → tenant) is dropped: it could only attribute, and only
history.

Example of the metadata an end user's top-up invoice would carry:

```text
pymthouse_credit_authority = m4
m4_purpose       = end_user_prepaid
m4_payer_id      = <payer>
m4_tenant_id     = <tenant>
m4_actor_id      = eu_<end_users.id>
m4_allocation_id = <allocation>
```

Two panels per app and plane:

- **Invoices.** From the change forward. The receipt is still the record of what was credited;
  the invoice is the customer's document. The webhook that writes the receipt also stores the
  payment's Stripe invoice id on it (a new nullable `invoice_id` column), so the panel is the
  tenant's receipts that have an invoice, and each row opens the hosted invoice on the account
  the receipt already names (`stripe_account_id`: the platform or a Connected Account). No
  search across Stripe accounts by metadata is needed; the metadata is there for anyone reading
  the invoice in Stripe.
- **Billing history before the clearinghouse.** App-keyed, read at request time through the
  existing listing functions. Not tenant-attributed; an app had no tenant then.

This is new money-path work, small but in the payment creation code. Items to settle before
build are in §10.

### 5.2 Payment history

A read model over `clearinghouse_prepaid_receipts`, newest first:

- **Per tenant:** receipts for the app and plane. Columns: payer, purpose, amount, state, time,
  invoice link.
- **Per payer:** receipts for one payer **of one app**. `payer_id` is the app's external user
  id (or `owner:<users.id>`), and an external id belongs to one app alone
  ([adr-app-tenants.md](adr-app-tenants.md)), so the read is keyed by `(client_id, payer_id)`.
  Only a builder, who is a user of the platform default app, has one history on their account.
- **Platform default tenant only:** promo ledger entries (`fund`, `starter`, `credit`,
  `migration`) in the same timeline, labelled by kind.
- **Owner funding and pauses** (§5.4) in the tenant they were made in.

**Schema change.** The queries above have no index today. One migration adds:

- `clearinghouse_prepaid_receipts (tenant_id, created_at)` and
  `(client_id, payer_id, created_at)`
- `platform_promo_ledger (payer_id, created_at)`
- `clearinghouse_prepaid_receipts.invoice_id`, nullable (§5.1)

**What it does not show.** History is captured payments, not net. A refund made in the Stripe
dashboard is invisible here; the page says so.

### 5.3 Builder credits

Credits are promotional money the admin moves from the platform default app's grant into a
builder's allocation in that tenant. They are built, idempotent and audited
(`drawPlatformPromo`, `platform_promo_ledger`, audit action `admin_credit_grant`). The routes
take `Idempotency-Key` and answer refusals as `application/problem+json` (RFC 9457).

- **Admin:** issue a credit to a builder through the existing
  `POST /api/v1/admin/billing/owners/[userId]/grants`, or to an agent of the platform default
  app through `…/apps/[appId]/users/[externalUserId]/grants`; see promo totals, the credit
  list, and retry unconfirmed entries (`POST …/platform/promo/retry`, which has no UI today).
- **Builder:** credits to their own account appear in their history on `/billing`, read-only.
- **App tenants:** no credits section. A credit to a user of a developer's app is not supported
  and stays out of scope; promo is defined against the platform grant, and money never moves
  between grants.

No new money mechanism. The console keeps calling the same routes while it lives (§8).

### 5.4 Sandbox funding and pause

**Fund a sandbox user.** The owner moves an amount from the app's sandbox grant's unallocated
balance into one user's allocation. Mechanism: existing `m4Client.fundAllocation`, which draws on
unallocated. Rules:

- Sandbox plane only. The route refuses a live tenant.
- Never the platform default app, for owner or admin. Its unallocated balance is promo and
  payers' money passing through, and the promo ledger's rule (draws never exceed what was
  funded) only holds if every draw goes through `drawPlatformPromo`. `readOwnerGrants` already
  leaves that app out for the same reason.
- The user must already have an allocation (a payment route row). The UI never allots (§2).
- The amount must not exceed the grant's unallocated balance as just read; the engine is the
  final check.
- Recorded before the clearinghouse is asked, as the promo ledger does, in a new table
  `clearinghouse_allocation_actions` (id, kind `fund | pause | resume`, app, plane, tenant,
  actor, allocation, amount, operation ref, status, created by, note). The ref derives from the
  row alone, so a retry repeats the same command. The row is what payment history shows.

**Pause or resume an allocation.** Either plane. A new `m4-client` operation
`setAllocationStatus(tenantId, actorId, status)` wrapping engine `POST …/allocation/status` with
`active` or `paused`. Reversible, and no money moves.

- Each pause and resume is a row in `clearinghouse_allocation_actions`, so the record says who
  paused. The engine keeps one status and no author.
- **An admin's pause stands.** An owner's resume is refused when the latest pause was made by a
  platform admin; only an admin lifts it. This follows the ADR's rule that an operator's
  suspension is never undone on the user's side.
- Not offered to owners on the platform default app, where the allocations are builders' own
  accounts.

## 6. New server-layer work

| Need | Proposal | Type |
| --- | --- | --- |
| Admin tenant list and detail | Library reads over `app_clearinghouse_tenants`, `clearinghouse_payment_routes`, receipts; existing `getGrant`/`getActor` | New reads, existing data and operations |
| Grant-owner page | The same reads behind `getAuthorizedProviderApp`; extend `owner-grants.ts` rather than duplicate it | New page, existing guard |
| Payment history | Read functions per tenant and per payer; index migration (§5.2) | New reads, **migration** |
| Release a held receipt | Admin route wrapping `releaseReceipt`, with operator and reason as the CLI takes them | New route, existing function |
| Promo retry in the UI | Existing `POST …/platform/promo/retry` | Existing route |
| Builder credit read | Read over `platform_promo_ledger` by payer | New read, existing table |
| Invoices on m4 top-ups | `invoice_creation` with m4 metadata in the Checkout builders; the webhook stores the invoice id on the receipt | **Money-path change**, column in the §5.2 migration |
| Sandbox user funding | Owner route, `clearinghouse_allocation_actions` table, existing `fundAllocation` | New route, **migration** |
| Pause and resume | `m4Client.setAllocationStatus`; owner and admin route; rows in the same table | **New `m4-client` operation** |
| Wallet coverage panel | `m4Client.getWalletReport` wrapping engine `GET /v1/clearinghouse/wallet`; read-only | **New `m4-client` operation** |
| Reconciliation against the engine (optional) | `m4-client` reads of `GET /tenants` and `GET …/actors`, following `Link` pages | Optional new operations |

Removed from revision 2: an `m4-client` allot operation, a revoke operation, an engine-led actor
list, a tenant-keyed invoice route built on the derivation chain, and credit read views for app
tenants.

## 7. Permission split

| Principal | Reads | Money-moving and state-changing actions |
| --- | --- | --- |
| Platform admin (`users.role = admin`) | Every tenant, payer, receipt, invoice, promo entry | Issue builder credits, retry promo, release receipts, pause and resume, sandbox funding of developer apps (never the platform default app, §5.4) |
| App owner (`developer_apps.owner_id`) | Their apps' tenants | Sandbox grant top-up, sandbox user funding, pause and resume |
| Provider admin (`isProviderAdmin`) | The app's tenants | None |
| Builder | Credits and payments on their own account | Their own top-up (existing) |

- Reads use `getAuthorizedProviderApp`; admin pages use the existing admin guard. Owner actions
  check `app.ownerId === userId` or admin on top of it, never below.
- Actors (end users) are data in both views, never principals.
- **Cross-site requests.** The admin guard already accepts the dashboard session cookie as well
  as the console's Bearer token (`getAdminUser`), so the credit routes can be driven by a cookie
  today; in practice only the console calls them. This design makes the cookie the normal path
  and adds more mutating routes. What protects session-authenticated mutations from cross-site
  requests has to be confirmed and stated before build (§10).

## 8. Customer-service console boundary

**Decision: the console is frozen and not ported. This design does not retire it.**

The console's functions were built for OpenMeter billing: Owner Paid tiers, starter defaults,
owner overrides, OpenMeter credit grants. Some may no longer apply, and some need a ground-up
redesign for top-up-first billing. Carrying them into this UI would import that complexity, so
the management UI designs only what the clearinghouse model needs.

| Endpoint(s) | UI today | Disposition |
| --- | --- | --- |
| `GET …/apps`, `GET …/apps/[appId]` | Console | Stay for the console. The admin tenant list is a new read, not a wrapper |
| `GET …/owners`, `GET/PATCH …/owners/[userId]` | Console | Stay with the console. Owner `PATCH` (overrides) is out of scope here |
| `POST …/owners/[userId]/grants` | Console | **Shared.** The mechanism of record for builder credits; the management UI becomes a second consumer |
| `POST …/apps/[appId]/users/[externalUserId]/grants` | Console | **Shared for the platform default app only** (a builder or an agent; it refuses every other m4 app). Its OpenMeter branch stays with the console |
| `GET/PATCH …/platform`, `…/owner-tiers*` | Console | Stay with the console |
| `POST …/platform/promo/retry`, `GET …/platform/grant`, `POST …/platform/grant/fund`, `POST …/platform/starter-credits` | None | Promo retry and the grant read are surfaced in the admin view. Funding and the starter batch stay API-only for now |
| `…/apps/[appId]/migrate`, `…/platform/wallets/*`, `…/balance-move` | None | Out of scope |

Consequences:

- The console's OIDC client (`web_customer_service`), the Bearer branch in
  `src/lib/admin-auth.ts`, and the `/admin/billing` pointer page stay.
- The admin navigation gains the management UI beside the existing console link.
- No endpoint is deprecated by this design.

**When the console is finally retired** (a separate decision, after its remaining functions are
redesigned or dropped), the code to remove is: the OIDC branch in `admin-auth.ts`, the console
case in `src/lib/oidc/app-access.ts`, `src/lib/oidc/customer-service-*.ts`, the `DashboardLayout`
link and the pointer page. Routes left without a consumer get a deprecation notice, then
removal. The repository has no documented sunset practice; if one is wanted, the `Sunset` header
(RFC 8594) is the standard to adopt.

## 9. Design decisions and trade-offs

| Decision | Why | Cost |
| --- | --- | --- |
| Two ports, and the UI never allots | An allocation the worker did not make breaks that user until an operator revokes it | An owner cannot create an allocation for a user who has never needed one |
| Lists come from PymtHouse tables, balances from the engine per visible row | The engine's lists carry no balances and are unpaged or coarsely paged | An allocation made outside PymtHouse is invisible until reconciliation is built |
| No revoke in the UI | Revoke is whole, once, and on live returns users' money to the owner's grant | Ending an allocation stays an operator task |
| Owner funding is sandbox-only | On live the user pays and unallocated stays near zero | None on live; that is the ADR's rule |
| Invoices carry the tenant at creation | The association is written when it is known, instead of derived later through tables that can be rebound | A change in payment creation; possible Stripe invoicing fees |
| A table for allocation actions, not only an audit entry | History must show them, a record made before the call survives a crash, and a pause needs an author | One more table and migration |
| Wallet coverage is shown, not enforced | The engine reports and leaves the judgement to a person; a limit needs a price feed and a margin, and paid top-ups raise unspent grants as much as credits do | Over-commitment is caught by an operator looking, not by a refusal |
| Console frozen, not ported | Its features are OpenMeter-era and may be redesigned or dropped | Two admin surfaces for a while |
| One read library; the UI calls it from server components and adds routes only for mutations | The UI exposes no browser-callable read API, and the federation's payments API reuses the same functions | The library's shape is a contract two surfaces depend on |

## 10. Open items

1. **Off-session auto top-ups.** They do not go through Checkout (`prepaid-metadata.ts` names
   them as a second payment-creation path), so `invoice_creation` does not cover them. Decide
   whether they get an explicit invoice or a receipt only.
2. **Who issues a merchant top-up's invoice.** An app user's payment is collected through the
   app's Connected Account, so the invoice is the merchant's, with the merchant's branding and
   numbering. Confirm that is wanted, and how the platform reads those invoices.
3. **Stripe's fee for invoices on one-time payments.** Check current pricing for both the
   platform and connected accounts before turning `invoice_creation` on.
4. **Pause on a worker-made allocation.** The status change goes to the clearinghouse through
   `m4-client`, not through the worker. Confirm against the worker that a paused allocation is
   refused cleanly at spend time and resumes without re-registration.
5. **Cross-site request protection** for session-driven mutations (§7).
6. **Rebind orphans: confirm the designed default.** §4.3 shows rows naming a former tenant
   inline, flagged. The alternative is a separate operator page; nothing else depends on the
   choice.

Deferred, not designed here:

- **A coverage limit.** Refusing or warning when unspent grants exceed what the TicketBroker
  deposit covers. It needs an ETH/USD price source, a safety margin, and a rule for a stale or
  unfollowed deposit. Credits are already bounded by the promo funded, so the first place to
  apply it would be a warning on promo funding (`POST …/platform/grant/fund`) and on the panel,
  not a refusal on each credit. Revisit once the panel has been watched in production.

Resolved: tenant list source (PymtHouse table); plane handling (§4.3); invoice tenant keying
(§5.1); the console boundary (§8); allocation adjustment scope (§5.4); who may read (§7).

## 11. Coverage summary

| Concept | Exists today | New work |
| --- | --- | --- |
| Grant read | `m4Client.getGrant`, `readOwnerGrants` | None |
| Allocation read | `m4Client.getActor` | None |
| Payer list per tenant | `clearinghouse_payment_routes` | New read |
| Tenant list | `app_clearinghouse_tenants` | New read |
| Grant and allocation funding | `fundGrant`, `fundAllocation`, prepaid saga | None |
| Allotment | Worker admin port | None; never from the UI |
| Stripe top-ups | Checkout builders, webhook, saga | `invoice_creation` |
| Payment history | Receipts, promo ledger | New reads, index and column migration |
| Invoices | OpenMeter and Stripe listing (pre-m4 only) | Invoices on m4 top-ups, invoice id on the receipt |
| Builder credits | Admin grant route, promo ledger | New read, UI |
| Held receipt release | `releaseReceipt`, CLI | New admin route |
| Sandbox user funding | `fundAllocation` | Route, allocation-actions table |
| Pause and resume | Engine route | New `m4-client` operation, route |
| Wallet coverage | Engine wallet report | New `m4-client` read, panel |
| Engine reconciliation | Engine list routes | Optional `m4-client` operations |

## 12. Related work and dependencies

This design is one of four pieces of the same scope.

| Piece | Relation to this design |
| --- | --- |
| [design-federation.md](design-federation.md) | The machine surface over the same structure. It reuses this design's read library and its two ports, and confines an app credential to its own app's tenants |
| [adr-resource-server.md](adr-resource-server.md), pull request 707 | Rebuilds `withAdminGuard` on one resource-server verifier and adds a structural test over routes. **Mutating routes in this design (tasks 5 to 8) land after it**, so they are written once, against the new guards |
| Engine payment events (D90, proposed in `livepeer-builder-core`) | Carries settled usage, not funding. Nothing here depends on it |
| Credential scoping ([design-federation.md](design-federation.md) §7) | Would move reads and in-tenant changes (pause, sandbox funding) from the clearinghouse admin key to short-lived tenant-scoped tokens through the worker. It replaces `m4Client.setAllocationStatus` in §5.4 if it lands first, and settles open item 4 |

What the `livepeer` app's own card payments (`apps/card-payments`, `docs/card-payments.md` there)
change for this design:

- **Refunds are handled there**, by ending a customer's allocation and allotting what they keep.
  Refunds stay out of scope here (§1), but PymtHouse serving that contract
  ([design-federation.md](design-federation.md) §5.1) reopens the question for customers'
  payments. This UI's rule that an allocation is never revoked from the UI is unaffected.
- **Coverage is enforced there for sales**: a sale the tenant's funds do not cover is refused
  before any charge. That is the first concrete form of the coverage limit deferred in §10.

Patterns adopted from the operator console of the `livepeer` app, which this UI should match:

- **Actions as code.** The §7 table becomes one `can(role, action)` function that every mutating
  route calls, with a test that fails on a route that does not.
- **A recent sign-in for money actions.** Credits, receipt release, sandbox funding and pause
  require a fresh sign-in; this also narrows open item 5. The console there asks only before
  changes that cannot be put right by asking again, and lets an operator confirm in place with
  a passkey; the same split applies here (pause is reversible, a credit is not).
- **Every change on the record.** Who made it and from where, readable by everyone with a role.
- **Read-only ports for read paths.** A page receives only the read operations of a port, as
  `readOwnerGrants` already does, so a read path cannot reach a write.

## 13. Implementation tasks

In build order. Each is independently shippable; 1 to 4 are read-only and have no dependency
outside this document. Tasks 5 to 8 follow pull request 707 (§12).

1. **Migration** for the receipt and promo ledger indexes and the receipt's `invoice_id` (§5.2).
2. **Read library** keyed by `(appId, plane)`: tenant list, tenant detail (grant, payers with
   balances under a deadline), receipts, per-payer history. Extend `owner-grants.ts` and
   `owner-grant-view.ts`; do not fork them.
3. **Admin pages**: `/admin/tenants` list and detail, with the plane in the URL, and the wallet
   coverage panel (`m4Client.getWalletReport`).
4. **Grant-owner page** under `/apps/[id]` from the same components, guarded by
   `getAuthorizedProviderApp`; link from `/billing`.
5. **Operator actions**: admin route for `releaseReceipt`; promo retry and promo totals in the
   platform default tenant's detail. Settle open item 5 first: it gates every task that adds or
   newly drives a mutating route from the session cookie (5, 6, 7 and 8).
6. **Builder credits**: admin issue form on the two existing grants routes; read on `/billing`.
7. **Pause and resume**: `clearinghouse_allocation_actions` migration,
   `m4Client.setAllocationStatus`, route, the admin-pause rule. Settle open item 4 first, as
   well as item 5.
8. **Sandbox user funding**: route on the same table, history rows.
9. **Invoices on m4 top-ups**: settle open items 1 to 3, then `invoice_creation` in the Checkout
   builders, the webhook writing `invoice_id`, and the invoices panel.
10. **Optional**: engine reconciliation action.
