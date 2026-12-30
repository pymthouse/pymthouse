# Management UI and federation: task status

A working log for agents coordinating on this scope. Update it when a task changes state. Dates
are absolute. Last updated: 30 December 2026.

Designs: [design-management-ui.md](design-management-ui.md) (revision 3),
[design-federation.md](design-federation.md) (revision 2),
[adr-resource-server.md](adr-resource-server.md). The two designs and this log are on
`feat/management-ui-reads`; the resource-server ADR is on pull request 707's branch, so its
links resolve once both are on `main`.

## Where the work is

| Branch | Repository and worktree | State | Pushed |
| --- | --- | --- | --- |
| `feat/oauth-resource-server` (pull request 707) | pymthouse, `/home/elite/repos/pymthouse-pr-707` | Merged with `main`, five review findings fixed, gateway re-pinned; head `105b5f81`; every check passes | Yes |
| `pymthouse/per-actor-engine` | `pymthouse/inference-gateway`, `/home/elite/repos/wt/gateway-pymthouse` | Engine pin moved to `70a7bb1e`; head `43cf911` | Yes |
| `feat/management-ui-reads` | pymthouse, `/home/elite/repos/pymthouse-mgmt-ui` | Read library, migration `0071`, admin pages, owner page and the design docs committed | Yes |

Both pymthouse worktrees have `node_modules` symlinked to the main checkout's. It is untracked;
do not commit it. Running `next dev` in a worktree rewrites `AGENTS.md` (a Next.js upgrade
block); that change was reverted and is not part of this work.

## Deploying: what pull request 707 now changes

1. **The gateway is re-pinned** (30 December 2026). `config/railway/stack.json` on the branch
   pairs `builderCore.ref` `70a7bb1e` with `inferenceGateway.ref`
   `43cf91143231d49a2b230f67449fa94fbed684c7`, whose `uv.lock` names `70a7bb1e`. The earlier
   pin, `ea26c71a`, locked the engine at `134f2c8a` (the v0.3.0rc3 merge); pip refused the pair
   and the `Engine parts` workflow failed. The commit message of `105b5f81` names `e039aba7`
   as the engine `ea26c71a` asked for; that is wrong, `e039aba7` is what the next gateway
   commit (`383c177`) moved to. The change itself is right.
2. **The new gateway pin is not only a re-lock.** `ea26c71a` to `43cf911` brings three gateway
   commits to the worker image when it is next deployed:
   - `3f33345`: the engine's routes are merged into the gateway's one published OpenAPI schema;
   - `383c177`: the engine pin moved from `134f2c8a` to `e039aba7`, the v0.4.3rc1 merge
     (superseded by the next);
   - `43cf911`: the engine pin moved to `70a7bb1e`. No gateway source changed; its `mypy` and
     1015 tests pass against that engine.
3. **John's hold condition ("until the gateway is re-pinned") is met, and the merge is still
   John's call.** A "changes requested" review from `pymthouse-code-reviewer-3` stands, and the
   five Copilot threads are fixed in code but not replied to or resolved.
4. **707's audience cutoff is not flipped.** `BUILDER_API_RESOURCE` still defaults to the issuer
   and `RESOURCE_SERVER_ALLOW_ISSUER_AUD` is on. Choosing the identifier and the cutoff date is
   an operator decision.
5. **Migration `0072_clearinghouse_history_indexes`** adds three indexes and changes no row. It
   is on `feat/management-ui-reads` only (renumbered from 0071 after PR #711's
   `0071_stripe_connect_payments` merged). Another branch that adds a migration must take the
   next number and the next `drizzle/meta/_journal.json` index after it, or renumber this one.
6. **The management pages need no new configuration.** They read through the existing
   `M4_PRIVATE_URL` and `M4_ADMIN_TOKEN`. The wallet coverage panel calls
   `GET /v1/clearinghouse/wallet`, which the clearinghouse serves only when its payment provider
   reports the escrow; without it the panel says the wallet is not reported.

## For review

**Pull request 707, commits `25312cef`, `d3ca79f5` and `105b5f81`:**

- `25312cef` merges `main`. The only conflict was `config/railway/stack.json`: it keeps the
  branch's file with `main`'s `builderCore` entry.
- `d3ca79f5` answers the five open Copilot threads: a token issued in the future, a
  non-finite `exp`/`iat` and `exp <= iat` are refused; an `m2m_` client id resolves to its
  app's public id (`resolvePublicAppId`); a non-string `alg` is a 401; the Bearer scheme is
  matched without case; the Turnkey refusal on `/end-users` carries `WWW-Authenticate`.
- `105b5f81` re-pins the gateway (above). Checked by running the workflow's own steps locally
  against the pushed refs: the pip install resolves, `ruff`, `mypy --strict` and 59 tests pass.
- Checked: `tsc --noEmit` clean; `npm test` has 4 failures locally, all in
  `src/lib/openmeter/{owner-starter-plan,app-user-subscription-lifecycle,signed-ticket-events}.test.ts`,
  which fail the same way on `main` in this environment. Both `test` checks pass on GitHub.

**`pymthouse/inference-gateway`, commit `43cf911`** on `pymthouse/per-actor-engine`:
`pyproject.toml` and `uv.lock` only.

**`feat/management-ui-reads`, commit `34d82d23`** (`src/lib/clearinghouse/management/`):

- `tenant-grant.ts`: one grant under a deadline; `readOwnerGrants` now calls it.
- `tenants.ts`: the tenant list and an app's tenants by plane.
- `payers.ts`: a plane's payers from `clearinghouse_payment_routes`, balances per row under a
  deadline.
- `payment-history.ts`: a tenant's receipts; one payer's receipts in one app.

**`feat/management-ui-reads`, commit `e1f8452d`** (the pages):

- Routes: `/admin/tenants`, `/admin/tenants/{appId}/{plane}`, `/apps/{id}/clearinghouse` (a
  redirect to the plane the app bills on) and `/apps/{id}/clearinghouse/{plane}`.
- One view for both audiences: `src/components/clearinghouse/TenantDetailView.tsx`, loaded by
  `management/tenant-detail.ts`. `audience="operator"` adds a payment's last error and Stripe
  account; the owner's page renders neither.
- Access: `/admin/*` by the existing admin layout; the owner page by
  `getAuthorizedProviderApp` (owner, provider admins, platform admins), and the tenant is found
  from the authorized app, never from an id in the request.
- `m4-client.ts` gains `getWalletReport`; `management/wallet-coverage.ts` reads it for the
  panel, shown on the platform default tenant's page.
- Navigation: an admin item "Clearinghouse", an app sub-item "Clearinghouse", and a link from
  each grant strip on `/billing`.
- **Verified on 30 December 2026** against a throwaway PostgreSQL 17 with every migration
  applied (including `0071`), seeded tenants, 31 payers and 40 receipts, and a stand-in
  clearinghouse: every query in `tenants.ts`, `payers.ts` and `payment-history.ts` ran; the
  pages were requested as an admin, the owner, another developer and with no session, and
  their HTML was read. Two admin detail pages (an app's sandbox tenant and the platform
  default tenant with the coverage panel) were also looked at as screenshots; the list and the
  owner page were not. `tsc`, `eslint` and the tests pass (56 in the touched suites, the
  database test included).
- **Not verified:** the `/billing` link (the billing page's data did not load without
  OpenMeter, so no grant strip rendered there); a real clearinghouse's wallet report.
- Known gaps, deliberate: no invoices section (task 9); the receipt `invoice_id` column waits
  for that task; no promo totals or builder credits on the platform default tenant (task 6);
  a tenant's history is read by the bound tenant id, so receipts naming a former tenant after
  a rebind are not shown; the app sub-item shows for apps that are not on the clearinghouse,
  where the page says the app has no balance there.

## Task list

Management UI ([design-management-ui.md](design-management-ui.md) §13):

| # | Task | State |
| --- | --- | --- |
| 1 | Index migration | Done, pushed, applied on a test database |
| 2 | Read library | Done, pushed, SQL run on a test database |
| 3 | Admin pages (`/admin/tenants`, detail, wallet coverage panel) | Done, pushed |
| 4 | Grant-owner page under `/apps/[id]` | Done, pushed |
| 5 to 8 | Operator actions, builder credits, pause, sandbox funding | Not started; wait for 707 |
| 9 | Invoices on m4 top-ups | Not started; open items 1 to 3 |

Federation ([design-federation.md](design-federation.md) §11):

| # | Task | State |
| --- | --- | --- |
| 1 | Land pull request 707 | Pushed, checks pass; merge is John's call (above) |
| 2 | Read library | Shared with the management UI, above |
| 3 to 10 | Route inventory, payments API, card-payments contract, usage push, tenant-scoped tokens, issuer binding, enterprise workers | Not started |

## Decisions an agent should not reopen without John

- Refunds are out of scope for the management UI.
- The customer-service console is frozen, not ported and not retired.
- The UI never allots or revokes an allocation; a new allocation is the worker's.
- Owner funding of a user is sandbox-only; never on the platform default app.
- m4 top-ups will create invoices that carry the tenant.
