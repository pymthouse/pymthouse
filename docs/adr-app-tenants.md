# ADR: one M4 tenant per app, and one builder account per owner

Status: accepted by John on 2026-12-06. Supersedes [adr-owner-tenants.md](adr-owner-tenants.md) (one tenant
per app owner, accepted 2026-12-02), including its money rules.

## Context

The owner-tenant ADR gave each app owner one M4 tenant (one grant) per Stripe plane, shared by all of the
owner's apps. In practice an app is the unit of money for its users:

- One owner can hold many apps. The platform administrator owns 17 on staging, the platform default app
  among them. A shared grant mixes their users' money, so one app's users can draw down money paid in for
  another.
- An app's users, payments and balance are managed per app everywhere else: billing configuration, Stripe
  Connect, the M2M client, the `balance_authority` switch.
- An owner is also a user: of their own apps, while building and testing them, and of the platform itself.
  They have one billing page and one balance, and that has to stay true however many apps they own.

## Decision

There are two kinds of grant: one per developer app, and the platform default app's. Every allocation is
a user's allocation in one of them.

| Payer | Their allocation | Funded by |
| --- | --- | --- |
| A user of a developer's app (made by the app's backend: M2M, its API keys) | `eu_{end_users.id}` in that app's tenant | Their own payments, through the app's checkout |
| A builder (PymtHouse account), the administrator included | `eu_{end_users.id}` as a user of the platform default app, in its tenant | Their own payments to PymtHouse |
| An app owner using any of their own apps (the M2M token with no `external_user_id`) | Their builder allocation, the row above | The same: one balance |

- **Tenant per app.** Each app has one M4 tenant per Stripe plane, live and sandbox, operated by its owner.
  `app_clearinghouse_tenants`, keyed by `(app_id, livemode)`, with `tenant_id` unique: a tenant funds exactly
  one plane of one app. The platform default app is an app like any other, operated by the administrator.
- **Users of a developer's app are that app's alone.** Its backend names them (`external_user_id`), and an id
  it gave its user is that app's, even when it equals the owner's PymtHouse id.
- **A builder's account is their allocation in the platform default app.** Builders join it as users, keyed
  by their PymtHouse user id: when they mint a network key, and otherwise on first need (an owner's token, a
  top-up), while the default app is on M4. An operator's suspension of that user stands, and the account is
  never reactivated on need. An owner's token, from any of their apps, is paid from this allocation, so an
  owner has one balance. The separate owner actor (`owner-{users.id}`) and its per-tenant allocation are gone.
- **Builders pay PymtHouse.** A builder adds credit with `POST /api/v1/me/credits/top-up`: a Checkout on the
  platform Stripe account, crediting their allocation through the prepaid saga. The default app's billing
  plane must be the platform key's (409 otherwise), so the credit lands in the tenant the builder spends from. The webhook
  accepts an end user's payment collected on the platform account for the platform default app only; every
  other app's users pay through its Connected Account.
- **The token is the payer's.** `tenant_id`, `sub`, `client_id`, `external_user_id` and `billing_subject_key`
  all name the payer and the payer's app. The requesting app only authorizes. An owner's usage of their app
  is therefore attributed to their builder account, not to that app.
- **Workers.** A tenant is served by the worker of its operator, the app's owner (`WorkerResolver(ownerId,
  livemode)`). The default app's tenant is the administrator's, so it is on the platform worker, and so is
  every owner's own usage. A builder's own worker (unified plan PR 2) serves the tenants of their apps, not
  their builder account: that would need the default tenant's admin key.
- **Tenant creation.** Automatic, on the app's first M4 need for a plane, with a $0 grant. The onboarding
  reference is `app-tenant:v1:{plane}:{app_id}`, so a repeat after a crash answers the same tenant. Admin-key
  references are `app-tenant-key:v1:{tenant}:{uuid}`. The admin key goes to the worker and is not kept.
- **Binding.** `scripts/clearinghouse-bind-app-tenant.ts` binds or unbinds (`none`) a plane of one app.
- **Ownership changes.** Reassigning an M4 app to another owner stays refused until the new owner's worker
  can be made to serve its tenant.
- **Deletion.** Deleting an app is refused with 409 `clearinghouse_tenant_held` while it holds a tenant.
  Tenants are made on first use, so this applies to every M4 app that was ever used: an operator settles the
  grant, then unbinds it. Because a tenant always belongs to an app, an account with no apps holds none, so
  the account check is "owns apps" again and `DELETE /api/v1/me/account` no longer reports
  `holdsClearinghouseTenants`.

## Money (owner decisions, 2026-12-06)

- **Any user can use any app.** A user of several apps has an allocation, and a balance, in each.
- **Money never moves between grants.** The clearinghouse has no cross-grant transfer, and money a merchant
  app collected through Stripe Connect cannot pay for another app. There is no wallet spendable in every app.
- **The live user pays.** On the live plane every allocation is funded by its own user's payments. Owner
  roll-up (an owner's wallet paying for their users) is removed. A live grant's unallocated balance stays at
  about zero: each payment goes to the grant and on to the payer's allocation.
- **Sandbox usage is paid by the app's owner, with real money.** A Stripe test-mode payment never funds a
  grant in production. The owner funds their app's sandbox grant with a live payment. A sandbox user's test
  payment moves that amount from the grant's unallocated balance into their allocation (an allocation top-up
  draws on unallocated), and is refused or held when the owner's funds run out. Separate sandbox and live
  grants keep owner money and user money apart. Staging, which has no live Stripe, gets a setting that lets
  test payments fund grants; it is never on in production.
  - **How (built 2026-12-07).** Where test payments fund no grant (`test-funding.ts`), a sandbox user's
    checkout is refused before any charge (409 `sandbox_funds_short`) unless the app's sandbox grant has
    the amount unallocated, and an owner's test top-up is refused (409 `test_payment_funds_no_grant`). The
    prepaid saga skips the grant leg for a test payment and funds the user's allocation from the grant's
    unallocated balance; a payment those funds no longer cover when it lands is held for an operator, who
    releases it once the owner has funded the grant. Staging sets
    `CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS=1`; `VERCEL_ENV=production` ignores it.
  - **Owner funding.** The app's owner funds its sandbox grant with
    `POST /api/v1/apps/{id}/billing/sandbox-grant/top-up` (owner session, M4 apps), a Checkout on the platform
    key. A live payment is the one payment that funds the other plane: its receipt purpose is
    `sandbox_grant_funding` (0063), grant only, and every tenancy check uses the plane it funds
    (`fundedLivemode`). Its ref keeps the payment's plane (`owner-grant:v1:live:platform:<pi>`). On staging
    the platform key is in test mode, so the owner's test payment funds the sandbox grant directly under the
    staging setting.
- **Platform promo.** The PymtHouse admin manages promotional money in the platform default app's grant
  (owner decision, 2026-12-06).
  - **Funding.** The admin funds it from the platform's own money, with no payment
    (`POST /api/v1/admin/billing/platform/grant/fund`).
  - **Drawing.** The admin moves promo from it into builders' allocations: as starter credit, or as a
    customer-service credit (the existing `owners/{userId}/grants` and `apps/{appId}/users/{id}/grants`
    routes, once the default app is on M4).
  - **The ledger.** `platform_promo_ledger` records every fund and draw before the clearinghouse is asked,
    under a ref derived from the entry alone.
  - **Starter credit.** Each builder gets starter credit once per plane: their owner billing override
    (`starterIncludedUsdMicros`, set by customer service) or else the platform's
    `builderStarterCreditUsdMicros` ($5 by default, $0 turns it off), both on the existing admin APIs.
    - It is granted after their first paid use (a router token their account pays for, or a top-up).
    - Builders already using the platform get it from `POST /api/v1/admin/billing/platform/starter-credits`.
    - Agents of the default app are not builders and get none.
  - **The rule.** Promo draws never exceed what was funded. A payer's own top-up passes through the same
    grant's unallotted balance on its way to their allocation, so a draw is reserved against the promo
    funded, not against the grant's unallotted figure.
- **Subscriptions are disabled for M4 apps; top-up only**, auto-top-up included ("Moving an app" below). A plan can come back as a
  recurring top-up whose credit rolls over. An allowance that expires each period needs the clearinghouse to
  return part of an allocation to its grant; it can only revoke a whole allocation, which returns everything
  unspent, once. Usage billed in arrears needs credit beyond the prepaid balance (unified plan PR 8).
- **Margin is per app.** Each app sets its own; there is no owner-wide margin.

## Moving an owner (0061)

An owner moves to M4 with all their apps (owner decision, 2026-12-06). Their OpenMeter owner wallet moves into
their builder account. A payer is the default-app user the wallet belongs to: a PymtHouse user, or an agent,
since agents bill an owner wallet too.

- **The old rail closes first.** The old signer and its token mint refuse an M4 app at every OpenMeter balance
  (`signing_moved`). An app's work then runs only through the worker, which signs at the new signer with the
  allocation's Batteries key. So once the default app and every app the payer owns are on M4, nothing can
  spend the wallet. From the moment a payer's move starts, the mint also refuses every token their wallet
  would pay for, whatever the app, so an app they create later (it starts on OpenMeter) cannot spend the
  wallet a second time. A signer token lives five minutes, well inside the quiet period.
- **One wallet, one move.** A payer whose move started on one plane is refused on the other: the default
  app's plane changes at production cutover.
- **One row per payer and plane** (`owner_wallet_migrations`). Its states are `enrolled`, `snapshotted`,
  `completed` and `needs_operator`.
  - **Quiet period.** The first applied call records when the payer's last spend path closed. The wallet is
    read only 15 minutes later, because authorities are cached, signer authorizations last a while and
    metering lags.
  - **Snapshot, once.** The reading is frozen in the row: the wallet's credit (Konnect `live`), split into
    paid and free, and the Starter trial left in the cycle. Konnect keeps one balance and no remainder per
    grant, so the split comes from the grants' sources (`pymthouse topup` and `pymthouse onramp` were paid
    for; trial, manual, promo, plan_adjustment and anything unknown were not), with free credit taken as
    spent first: paid is the balance up to what the payer paid in (owner decision, 2026-12-07). It comes from a reader that creates nothing in OpenMeter, which matters
    because the Konnect org is shared with production. Anything unreadable is retried, never counted as
    zero.
  - **Waits and refusals.** Credit still arriving (Konnect `pending`) waits. Owner Paid and a negative
    balance go to an operator.
  - **Credit from the row.** Paid credit moves 1:1: the platform grant is funded, then the allocation,
    under `migration-grant` and `migration-alloc` refs derived from the row, because the platform holds
    that money. Free credit is drawn from promo (`promo-alloc`, scope `migration`, 0062), then the starter
    credit. When promo is short the move waits (`promo_short`) for an operator to fund it, then carries on.
  - **Check.** The wallet is read again. If its paid or free credit changed after the snapshot (a payment pinned to
    OpenMeter that landed late), an operator decides.
  - **Voiding.** The Konnect credit grants are not voided: the API for that is not confirmed, and the old
    rail already refuses the payer's apps.
- **Starter credit is decided by the migration.** A payer with a row is settled for starter credit: the
  on-use grant, the top-up and the batch all skip them. The migration gives min(the trial they had left,
  the starter amount); an agent gets none. A payer OpenMeter has no wallet for has nothing to move: their
  row is removed, and they get starter credit on first use like any new builder, so no promo is drawn for
  dormant accounts. The trial renews each calendar month, so the cap depends on when a payer moves.
  Enrolling everyone at the default app's flip
  (`POST /api/v1/admin/billing/platform/wallets/enrol`) stops builders who used up their trial getting the
  full amount on their next token.
- **Routes.**
  - `POST …/platform/wallets/{payerId}/migrate`: a dry run, or `{"apply": true}`.
  - `POST …/platform/wallets/migrate`: a batch of 20, paged by `?after=`. One payer's failure is that
    payer's `retry`, never the page's.
- **Apps.** An app moves on its own ("Moving an app", below), before its owner's wallet: preflight refuses a
  payer while any app they own is still on OpenMeter.
- **An operator runs it, once.** `scripts/clearinghouse-move-builders.ts` (`builder-moves-run.ts`) moves the
  default app and its builders in one supervised run, after the merchant apps' run:
  - **The default app.** It is put on the plane the operator names (`--plane`), only while it is still on
    OpenMeter, then flipped, and every payer is enrolled in the same sitting, so no existing builder is
    given new-builder starter credit in between. `--promo-usd` and `--promo-key` fund the platform grant's
    promo, which the free and starter credit draw on.
  - **Each builder's own apps** still on OpenMeter and billed to them are flipped. A merchant app is left to
    the apps' run, and its owner's wallet waits for it.
  - **Each wallet**, every unfinished one or those named with `--payer`, in passes: the first starts its
    quiet period, a later one freezes, credits and checks it. A short promo waits for an operator.
  - Without `--apply` it only reads. Each step is audited under the admin named with `--admin`, as the
    routes do, and the run can be repeated at any time.

## Moving an app (0064, 0065)

Existing users move in one supervised operator run (owner decision, 2026-12-07, replacing a scheduled
carry-on): moving them is a one-time transition, so it gets no lasting machinery. This is one app's part. The platform default app
moves with its builders' wallets, by the builders' run above.

- **Flip.** The app's balance authority becomes m4 (`setAppBalanceBinding`). From then:
  - the old signer refuses the app at every OpenMeter balance (`signing_moved`), so its users' OpenMeter
    balances stop changing;
  - every OpenMeter money-in path refuses it with 409 `m4_balance_authority`: plan checkouts and plan
    changes, the on-ramp, and admin grants. One-off top-ups, auto top-up included, are already routed to
    the clearinghouse by the app's authority. Payments created before the flip still credit OpenMeter when
    they land.
  - One row per app (`app_migrations`) records `flipped_at`, after the flip took effect. App users' quiet
    period starts there.
- **Plans.** A merchant app's users' OpenMeter plans end (`end-app-user-plans.ts`), so no new period is
  charged: a plan not yet started is deleted, and a live paid plan is cancelled at the end of its period.
  Starter plans charge nothing and are left. Users of an app billed to its owner cannot hold plans.
  - **Finding them.** The customer registry (`billing_customers`) is written best-effort, and in production
    neither it nor the app's users list covers everyone. So the move takes the registry's end-user customers
    for the app, and also looks up every key a user of the app can have: `eu_`, `sbx_eu_` and the legacy
    `clientId:externalUserId`.
  - **Nothing is made.** Lookups are by exact key, and the app's Starter plan is read, never created,
    because the Konnect org is shared by staging and production. A customer OpenMeter cannot answer for
    leaves the step to the next run, which repeats it safely; `last_error` says which.
  - **Resuming is refused.** Keeping a cancelled plan would charge again, so a resume for an app on the
    clearinghouse is refused (409 `m4_balance_authority`).
  - **Consequence.** Usage included in a plan's current period cannot be spent after the flip: the old
    signer refuses the app. Merchant free credit is dropped (owner decision), and included usage is
    treated the same way.
- **Users' balances (0065).** A merchant app on the live plane enrols each of its users at the flip
  (`app_user_balance_migrations`, one row per user). Each user's OpenMeter credit for the app moves into
  their allocation in the app's tenant (`app-user-balance-migration.ts`), with the owner move's steps:
  - **Quiet period** from the app's `flipped_at` (15 minutes).
  - **Snapshot, once.** The credit of every customer the user has in the app (`eu_` and legacy keys,
    summed) is frozen, split by grant source. Paid credit moves 1:1; free credit is dropped (owner
    decision) and only recorded. Credit still arriving waits. A negative balance goes to an operator, and
    so does a grant from a source PymtHouse does not know: it would count as free and be dropped. A user
    OpenMeter has no customer for completes with nothing moved.
  - **Credit from the row**: the app's grant is funded, then the user's allocation, which the app's worker
    makes if they have none (`migration-grant` and `migration-alloc`, scope `om`, id the row), on the
    plane the app was on at its flip. An allocation the worker cannot have (already allotted elsewhere,
    revoked) goes to an operator; anything else is retried.
  - **Check.** The credit is read again; a change goes to an operator.
  - **Sandbox and owner-billed.** A sandbox app's users are not enrolled: their balances start at $0 (owner
    decision). Users of an app billed to its owner hold no balance of their own.
  - **Preview.** A user's dry run reads their credit before the app is flipped too.
- **An operator runs it, once.** Moving existing apps is a one-time transition, so it is a supervised run,
  not something the system keeps doing: `scripts/clearinghouse-move-apps.ts` (`app-moves-run.ts`) takes the
  apps by id and a PymtHouse admin to record and audit the moves under.
  - Without `--apply` it only reads: each app's preview, and each user's credit next to their move's row.
  - With `--apply` it moves each app (retrying a step that may pass), then every user of each app that
    moved: it waits out the quiet period, retries what may pass, and reports anyone still waiting or
    parked (`needs_operator`) after its last pass.
  - Every step answers as it is when repeated, so the run can be repeated at any time.
- **Late payments.** A payment created before the flip can land after it, and still credit the user's
  OpenMeter wallet (merchant top-up, auto top-up; an on-ramp settle is refused once the app moved). Before
  the run, an operator expires the app's open Checkout sessions and closes its pending on-ramp sessions,
  so few can. Before a user's snapshot a late payment is counted, and before their move completes the
  check catches it. After that, the run's check finds it: repeated without `--apply`, it lists every
  completed move whose paid credit grew or has credit still arriving (`lateCredit`), and an operator moves
  the difference. Repeat it once the last Checkout sessions could have expired (24 hours).
- **Before a production app is flipped.** The live path has unit tests only: staging's apps are on the
  sandbox plane. Dry-run some of its users first.
- **Owners stop paying into a moving wallet.** Once an owner's wallet move has started, an Owner Paid
  upgrade or resume and an owner's OpenMeter top-up are refused with 409 `wallet_moved`: the wallet's
  figures are frozen, so new money there would be stranded.
- **Routes.**
  - `POST /api/v1/admin/billing/apps/{appId}/migrate`: a dry run (how many customers' plans it would end),
    or `{"apply": true}`.
  - `POST /api/v1/admin/billing/apps/{appId}/users/{externalUserId}/balance-move`: one user's move, a dry
    run (also before the flip, and after the move next to its frozen figures) or `{"apply": true}`.

## Migration (0058)

Additive, and fails closed: the migrator applies pending migrations in one transaction, so a refusal changes
nothing. Each owner tenant moves to the one app it can belong to:

1. The app whose payment routes or prepaid receipts name the tenant, if exactly one of the owner's apps does.
2. Otherwise, if no app has used it, the owner's only M4 app.
3. Otherwise the migration raises: an operator decides which app keeps the tenant, and re-runs it.

Worker registration moves with the tenant. Owner allocations do not: a payment route for an owner never
names an allocation, so no payment could reach one, and they are left behind at $0. `owner_clearinghouse_tenants`
is no longer read, and is dropped one release later. Production has no M4 tenants. On staging, the one owner's
two tenants move to Enterprise Demo, their one M4 app.

## Consequences

- **Owner tokens wait for the default app.** The platform default app is on OpenMeter, on staging and
  production, so an owner's token is refused (400 `invalid_target`) until it moves to M4 (unified plan PR 5).
  Builder accounts are made on first need, so the move needs no backfill of app owners.
- An owner with several M4 apps funds each app's sandbox grant separately. The billing page lists each app's
  grant by name and plane, and the sidebar shows what is held for users per plane, leaving out a plane when
  any of its grants cannot be read, so it never shows too little.
- **Follow-on work:** owner-funded sandbox top-ups, and refusing test-mode grant funding in production;
  removing owner roll-up and subscriptions from M4 apps; an engine request for returning part of an
  allocation to its grant.
- **The billing page and the sidebar show the builder account** once the default app is on M4. It sits beside
  the OpenMeter owner wallet, which stays until that owner's balance is moved. "Held for your app users"
  leaves out the default app's grant, which holds builders' own money.
