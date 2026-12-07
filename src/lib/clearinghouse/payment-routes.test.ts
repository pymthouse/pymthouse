import assert from "node:assert/strict";
import test from "node:test";

import { tenantForPlane, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import {
  adoptAllottedRoute,
  ensureEndUserRoute,
  PaymentRouteError,
  prepaidPaymentMetadata,
  registerEndUserRoute,
  type PaymentRoute,
  type CheckoutRouteDeps,
  type EndUserRouteDeps,
  type PaymentRouteRepository,
  type RouteRegistrationDeps,
} from "@/lib/clearinghouse/payment-routes";
import { AppTenantError, type TenantApp } from "@/lib/clearinghouse/app-tenants";
import { EndUserAlreadyAllotted } from "@/lib/clearinghouse/end-user-allocations";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const SANDBOX_TENANT = "tenant_sbx";
const m4App: AppBalanceBinding = {
  appId: "dev_app_1",
  ownerId: "owner_1",
  authority: "m4",
  m4Tenants: { live: ACTOR.tenantId, sandbox: SANDBOX_TENANT },
};

/** Routes in memory; `planeTenant` is the plane's binding as adoption sees it when it writes. */
function memoryRoutes(
  planeTenant: (livemode: boolean) => string | null,
): PaymentRouteRepository & { rows: Map<string, PaymentRoute> } {
  const rows = new Map<string, PaymentRoute>();
  const key = (appId: string, payerId: string, livemode: boolean) => `${appId}|${payerId}|${livemode}`;
  return {
    rows,
    async find(appId, payerId, livemode) {
      return rows.get(key(appId, payerId, livemode)) ?? null;
    },
    async upsert(route) {
      rows.set(key(route.appId, route.payerId, route.livemode), { ...route });
      return { ...route };
    },
    async adopt(route) {
      if (planeTenant(route.livemode) !== route.tenantId) return null;
      const k = key(route.appId, route.payerId, route.livemode);
      const held = rows.get(k);
      const current = held?.actorId && held.allocationId && held.tenantId === route.tenantId;
      if (!current) rows.set(k, { ...route });
      return { ...rows.get(k)! };
    },
  };
}

function deps(initial: AppBalanceBinding | null = m4App) {
  // The binding is read again on each load, as the real one is once a tenant is made.
  const state = { binding: initial && { ...initial, m4Tenants: { ...initial.m4Tenants } } };
  const repository = memoryRoutes((livemode) => state.binding && tenantForPlane(state.binding, livemode));
  const m4 = fakeM4(ACTOR);
  const stamped: unknown[] = [];
  const d: RouteRegistrationDeps = {
    loadBinding: async () => state.binding,
    repository,
    m4: m4.port,
    stampGrant: async (input) => {
      stamped.push(input);
      return "stamped";
    },
  };
  return { d, repository, m4, stamped, state };
}

type Arranged = ReturnType<typeof deps>;

/**
 * Checkout deps over the same routes. The app's tenant for an unbound plane is made as
 * `made_<app>_<plane>` and bound; a user's allocation is allotted as ACTOR's ids in the
 * plane's tenant. Both are recorded.
 */
/** The sandbox grant's unallocated balance and staging's setting, as `checkoutOf` reads them. */
let unallocated: bigint | null = 0n;
/** Owners whose OpenMeter wallet move has started. */
const movingOwners = new Set<string>();
let testPaymentsFund = true;

function checkoutOf(a: Arranged, made: string[] = [], allotted: string[] = []): CheckoutRouteDeps {
  const appTenant = async (app: TenantApp, livemode: boolean) => {
    const plane = livemode ? "live" : "sandbox";
    const bound = a.state.binding!.m4Tenants[plane];
    if (bound) return bound;
    const tenant = `made_${app.appId}_${plane}`;
    made.push(tenant);
    a.state.binding!.m4Tenants[plane] = tenant;
    return tenant;
  };
  const routeDeps: EndUserRouteDeps = {
    ...a.d,
    allot: async ({ appId, ownerId, externalUserId, livemode }) => {
      const tenantId = await appTenant({ appId, ownerId }, livemode);
      allotted.push(`${tenantId}|${externalUserId}`);
      a.m4.next("getActor", { kind: "applied", value: { ...ACTOR, tenantId } });
      return { tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
    },
  };
  return {
    loadBinding: a.d.loadBinding,
    repository: a.d.repository,
    appTenant: async (app, livemode) => ({ tenantId: await appTenant(app, livemode) }),
    endUserRoute: (binding, externalUserId, livemode) => ensureEndUserRoute(binding, externalUserId, livemode, routeDeps),
    unallocated: async () => unallocated,
    testPaymentsFundGrants: () => testPaymentsFund,
    walletMoveStarted: async (ownerUserId) => movingOwners.has(ownerUserId),
  };
}

const request = {
  app: "app_public",
  publicClientId: "app_public",
  externalUserId: "user_1",
  livemode: true,
  actorId: ACTOR.actorId,
  allocationId: ACTOR.allocationId,
};

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err) => err instanceof PaymentRouteError && err.code === code);
}

test("registration verifies the actor's allocation in the app's tenant, stores the route and stamps OpenMeter", async () => {
  const { d, repository, m4, stamped } = deps();
  const { route, openMeterStamp } = await registerEndUserRoute(request, d);
  assert.equal(openMeterStamp, "stamped");
  assert.deepEqual(route, {
    appId: "dev_app_1",
    payerId: "user_1",
    livemode: true,
    tenantId: ACTOR.tenantId,
    actorId: ACTOR.actorId,
    allocationId: ACTOR.allocationId,
  });
  assert.deepEqual(m4.calls, [{ op: "getActor", tenantId: ACTOR.tenantId }]);
  assert.equal(repository.rows.size, 1);
  assert.deepEqual(stamped, [
    { publicClientId: "app_public", externalUserId: "user_1", livemode: true, grantId: ACTOR.tenantId },
  ]);
});

test("re-registration with a new allocation replaces the route", async () => {
  const { d, repository, m4 } = deps();
  await registerEndUserRoute(request, d);
  m4.next("getActor", { kind: "applied", value: { ...ACTOR, allocationId: "alloc_2" } });
  await registerEndUserRoute({ ...request, allocationId: "alloc_2" }, d);
  assert.equal(repository.rows.size, 1);
  assert.equal([...repository.rows.values()][0].allocationId, "alloc_2");
});

test("registration rejects a mismatched or revoked actor", async () => {
  const { d, m4, repository } = deps();
  await rejectsWith(registerEndUserRoute({ ...request, allocationId: "alloc_other" }, d), "actor_mismatch");
  m4.next("getActor", { kind: "applied", value: { ...ACTOR, status: "revoked" } });
  await rejectsWith(registerEndUserRoute(request, d), "actor_revoked");
  m4.next("getActor", { kind: "permanent", status: 404, detail: "unknown actor" });
  await rejectsWith(registerEndUserRoute(request, d), "actor_mismatch");
  m4.next("getActor", { kind: "transient", detail: "down" });
  await rejectsWith(registerEndUserRoute(request, d), "clearinghouse_unavailable");
  assert.equal(repository.rows.size, 0);
});

test("registration rejects apps without an M4 tenant, owner payers and retired owner actors", async () => {
  const unbound = deps({ ...m4App, m4Tenants: { live: null, sandbox: null } });
  await rejectsWith(registerEndUserRoute(request, unbound.d), "tenant_unbound");
  assert.equal(unbound.m4.calls.length, 0);
  await rejectsWith(registerEndUserRoute(request, deps(null).d), "app_not_found");
  const { d } = deps();
  await rejectsWith(registerEndUserRoute({ ...request, externalUserId: "owner:owner_1" }, d), "invalid_request");
  // A retired owner allocation still exists at M4, but an owner now pays from their builder account.
  const retired = deps();
  await rejectsWith(registerEndUserRoute({ ...request, actorId: "owner-owner_1" }, retired.d), "invalid_request");
  assert.equal(retired.m4.calls.length, 0, "refused before asking the clearinghouse");
  const err = await registerEndUserRoute(request, unbound.d).catch((e) => e);
  assert.equal(err.status, 409);
});

test("checkout allots an M4 end user without a route once, then pins the registered route", async () => {
  const arranged = deps();
  const allotted: string[] = [];
  const checkout = checkoutOf(arranged, [], allotted);
  const pinned = {
    pymthouse_credit_authority: "m4",
    m4_purpose: "end_user_prepaid",
    m4_payer_id: "user_1",
    m4_tenant_id: ACTOR.tenantId,
    m4_actor_id: ACTOR.actorId,
    m4_allocation_id: ACTOR.allocationId,
  };
  const pay = () =>
    prepaidPaymentMetadata({ app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n }, checkout);
  assert.deepEqual(await pay(), pinned);
  // Verified at M4 and stamped on OpenMeter, as a registration is
  assert.deepEqual(arranged.m4.calls, [{ op: "getActor", tenantId: ACTOR.tenantId }]);
  assert.equal(arranged.stamped.length, 1);
  assert.deepEqual(await pay(), pinned);
  assert.deepEqual(allotted, [`${ACTOR.tenantId}|user_1`], "a registered route is not allotted again");
});

test("a route registered under a tenant the owner was rebound from is allotted again in the new one", async () => {
  const arranged = deps();
  await registerEndUserRoute(request, arranged.d);
  arranged.state.binding!.m4Tenants.live = "tenant_rebound";
  const allotted: string[] = [];
  const meta = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkoutOf(arranged, [], allotted),
  );
  assert.equal(meta.m4_tenant_id, "tenant_rebound");
  assert.deepEqual(allotted, ["tenant_rebound|user_1"]);
});

test("a router that cannot allot refuses the end user's checkout as unavailable (503), with no route", async () => {
  const arranged = deps();
  const checkout: CheckoutRouteDeps = {
    ...checkoutOf(arranged),
    endUserRoute: (binding, externalUserId, livemode) =>
      ensureEndUserRoute(binding, externalUserId, livemode, {
        ...arranged.d,
        allot: async () => {
          throw new AppTenantError("clearinghouse_unavailable", "not registered");
        },
      }),
  };
  const err = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  ).catch((e) => e);
  assert.ok(err instanceof PaymentRouteError && err.code === "clearinghouse_unavailable" && err.status === 503);
  assert.equal(arranged.repository.rows.size, 0);
  await rejectsWith(
    ensureEndUserRoute(m4App, "owner:owner_1", true, { ...arranged.d, allot: async () => assert.fail("allotted") }),
    "invalid_request",
  );
});

test("owner checkout pins a grant-only route; OpenMeter apps pin the legacy authority", async () => {
  const arranged = deps();
  const { repository } = arranged;
  const checkout = checkoutOf(arranged);
  assert.deepEqual(
    await prepaidPaymentMetadata({ app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n }, checkout),
    {
      pymthouse_credit_authority: "m4",
      m4_purpose: "developer_grant_funding",
      m4_payer_id: "owner:owner_1",
      m4_tenant_id: ACTOR.tenantId,
    },
  );
  assert.equal([...repository.rows.values()][0].actorId, null);
  const legacy = { ...checkout, loadBinding: async () => ({ ...m4App, authority: "openmeter" as const }) };
  assert.deepEqual(
    await prepaidPaymentMetadata({ app: "app_public", payer: { externalUserId: "u" }, livemode: true, amountUsdMicros: 5_000_000n }, legacy),
    { pymthouse_credit_authority: "openmeter" },
  );
});

test("registration and checkout select the tenant by the payment's plane, never the other plane's", async () => {
  // Sandbox registration asks M4 about the sandbox tenant and stores it.
  const arranged = deps();
  const { d, m4 } = arranged;
  m4.next("getActor", { kind: "applied", value: { ...ACTOR, tenantId: SANDBOX_TENANT } });
  const { route } = await registerEndUserRoute({ ...request, livemode: false }, d);
  assert.equal(route.tenantId, SANDBOX_TENANT);
  assert.equal(m4.calls[0].tenantId, SANDBOX_TENANT);
  const checkout = checkoutOf(arranged);
  const sandboxMeta = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: false, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.equal(sandboxMeta.m4_tenant_id, SANDBOX_TENANT);
  const ownerSandbox = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: false, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.equal(ownerSandbox.m4_tenant_id, SANDBOX_TENANT);
  const ownerLive = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.equal(ownerLive.m4_tenant_id, ACTOR.tenantId);
});

test("registration on a plane with no tenant is refused (409); checkout on it makes the app's tenant first", async () => {
  const liveOnly = deps({ ...m4App, m4Tenants: { live: ACTOR.tenantId, sandbox: null } });
  await rejectsWith(registerEndUserRoute({ ...request, livemode: false }, liveOnly.d), "tenant_unbound");
  assert.equal(liveOnly.m4.calls.length, 0);
  const made: string[] = [];
  const checkout = checkoutOf(liveOnly, made);
  const owner = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: false, amountUsdMicros: 5_000_000n },
    checkout,
  );
  // The app's tenant, from the binding and never from the payer's input
  assert.equal(owner.m4_tenant_id, "made_dev_app_1_sandbox");
  const user = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: false, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.equal(user.m4_tenant_id, "made_dev_app_1_sandbox");
  // A bound plane is used as it is.
  const live = await prepaidPaymentMetadata({ app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n }, checkout);
  assert.equal(live.m4_tenant_id, ACTOR.tenantId);
  assert.deepEqual(made, ["made_dev_app_1_sandbox"]);
});

test("an app tenant the clearinghouse cannot make refuses the top-up as unavailable (503)", async () => {
  const unbound = deps({ ...m4App, m4Tenants: { live: null, sandbox: null } });
  const checkout: CheckoutRouteDeps = {
    ...checkoutOf(unbound),
    appTenant: async () => {
      throw new AppTenantError("clearinghouse_unavailable", "down");
    },
  };
  const err = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  ).catch((e) => e);
  assert.ok(err instanceof PaymentRouteError && err.code === "clearinghouse_unavailable" && err.status === 503);
  assert.equal(unbound.repository.rows.size, 0);
});

test("a route the backend registers while a user is being allotted wins, and checkout pins it", async () => {
  const arranged = deps();
  const backendRoute = { ...request, allocationId: "alloc_backend" };
  const checkout = checkoutOf(arranged);
  const racing: CheckoutRouteDeps = {
    ...checkout,
    endUserRoute: (binding, externalUserId, livemode) =>
      ensureEndUserRoute(binding, externalUserId, livemode, {
        ...arranged.d,
        allot: async () => {
          // The app's backend registers its own allocation for this user meanwhile.
          arranged.m4.next("getActor", { kind: "applied", value: { ...ACTOR, allocationId: "alloc_backend" } });
          await registerEndUserRoute(backendRoute, arranged.d);
          return { tenantId: ACTOR.tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
        },
      }),
  };
  const meta = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    racing,
  );
  assert.equal(meta.m4_allocation_id, "alloc_backend");
  assert.equal([...arranged.repository.rows.values()][0].allocationId, "alloc_backend");
});

test("a rebind while the automatic route is verified does not overwrite the backend's route in the new tenant", async () => {
  const arranged = deps();
  const checkout = checkoutOf(arranged);
  const backendRoute: PaymentRoute = {
    appId: m4App.appId,
    payerId: "user_1",
    livemode: true,
    tenantId: "tenant_rebound",
    actorId: ACTOR.actorId,
    allocationId: "alloc_backend",
  };
  const racing: CheckoutRouteDeps = {
    ...checkout,
    endUserRoute: (binding, externalUserId, livemode) =>
      ensureEndUserRoute(binding, externalUserId, livemode, {
        ...arranged.d,
        allot: async () => {
          // While M4 verifies the allocation in the old tenant, the owner is rebound and the
          // app's backend registers its own route in the new tenant.
          arranged.m4.next("getActor", async () => {
            arranged.state.binding!.m4Tenants.live = "tenant_rebound";
            await arranged.repository.upsert(backendRoute);
            return { kind: "applied", value: ACTOR };
          });
          return { tenantId: ACTOR.tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
        },
      }),
  };
  const meta = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    racing,
  );
  // Checkout starts again under the new binding and pins the backend's route.
  assert.deepEqual([meta.m4_tenant_id, meta.m4_allocation_id], ["tenant_rebound", "alloc_backend"]);
  assert.deepEqual([...arranged.repository.rows.values()], [backendRoute]);
  assert.deepEqual(arranged.stamped, []);
});

/** Checkout whose allotments go through `allot`, over `arranged`'s routes and M4. */
function checkoutAllotting(arranged: Arranged, allot: EndUserRouteDeps["allot"]): CheckoutRouteDeps {
  return {
    ...checkoutOf(arranged),
    endUserRoute: (binding, externalUserId, livemode) =>
      ensureEndUserRoute(binding, externalUserId, livemode, { ...arranged.d, allot }),
  };
}

const userCheckout = { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n };

test("a rebind between allotment and registration allots again in the new tenant", async () => {
  const arranged = deps();
  const allotted: string[] = [];
  const checkout = checkoutAllotting(arranged, async ({ livemode }) => {
    const tenantId = tenantForPlane(arranged.state.binding!, livemode)!;
    allotted.push(tenantId);
    if (tenantId === ACTOR.tenantId) {
      // The owner is rebound just as the first allotment returns.
      arranged.state.binding!.m4Tenants.live = "tenant_rebound";
    } else {
      arranged.m4.next("getActor", { kind: "applied", value: { ...ACTOR, tenantId } });
    }
    return { tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
  });
  const meta = await prepaidPaymentMetadata(userCheckout, checkout);
  assert.equal(meta.m4_tenant_id, "tenant_rebound");
  assert.deepEqual(allotted, [ACTOR.tenantId, "tenant_rebound"]);
  // The allocation in the old tenant is never verified or stored.
  assert.deepEqual(arranged.m4.calls, [{ op: "getActor", tenantId: "tenant_rebound" }]);
  assert.equal([...arranged.repository.rows.values()][0].tenantId, "tenant_rebound");
});

test("an owner rebound again while checkout starts over is refused as a conflict (409)", async () => {
  const arranged = deps();
  let rebinds = 0;
  const checkout = checkoutAllotting(arranged, async ({ livemode }) => {
    const tenantId = tenantForPlane(arranged.state.binding!, livemode)!;
    arranged.state.binding!.m4Tenants.live = `tenant_rebound_${++rebinds}`;
    return { tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
  });
  const err = await prepaidPaymentMetadata(userCheckout, checkout).catch((e) => e);
  assert.ok(err instanceof PaymentRouteError && err.code === "tenant_rebound" && err.status === 409);
  assert.equal(rebinds, 2);
  assert.equal(arranged.repository.rows.size, 0);
});

test("an allotted route is not adopted once the plane is rebound off its tenant", async () => {
  const arranged = deps({ ...m4App, m4Tenants: { live: "tenant_rebound", sandbox: SANDBOX_TENANT } });
  const allocation = { tenantId: ACTOR.tenantId, actorId: ACTOR.actorId, allocationId: ACTOR.allocationId };
  await rejectsWith(adoptAllottedRoute(m4App.appId, "user_1", true, allocation, arranged.d), "tenant_rebound");
  assert.equal(arranged.repository.rows.size, 0);
  assert.deepEqual(arranged.m4.calls, []);
});

test("where test payments fund no grant, a sandbox checkout needs the owner's funds and an owner's test top-up is refused", async (t) => {
  t.after(() => {
    unallocated = 0n;
    testPaymentsFund = true;
  });
  testPaymentsFund = false;
  const arranged = deps();
  arranged.m4.next("getActor", { kind: "applied", value: { ...ACTOR, tenantId: SANDBOX_TENANT } });
  await registerEndUserRoute({ ...request, livemode: false }, arranged.d);
  const checkout = checkoutOf(arranged);
  const sandbox = (amountUsdMicros: bigint) =>
    prepaidPaymentMetadata({ app: "app_public", payer: { externalUserId: "user_1" }, livemode: false, amountUsdMicros }, checkout);

  unallocated = 4_000_000n;
  await rejectsWith(sandbox(5_000_000n), "sandbox_funds_short");
  assert.equal((await sandbox(4_000_000n)).m4_tenant_id, SANDBOX_TENANT, "covered by the owner's funds");
  unallocated = null;
  await rejectsWith(sandbox(1_000_000n), "clearinghouse_unavailable");
  await rejectsWith(
    prepaidPaymentMetadata({ app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: false, amountUsdMicros: 1n }, checkout),
    "test_payment_funds_no_grant",
  );
  assert.equal(
    (await prepaidPaymentMetadata({ ...userCheckout, amountUsdMicros: 50_000_000n }, checkout)).m4_tenant_id,
    ACTOR.tenantId,
    "a live payment needs no owner funds",
  );
});

test("an owner's live payment for the sandbox grant pins the app's sandbox tenant", async () => {
  const arranged = deps();
  const checkout = checkoutOf(arranged);
  const meta = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1", fundsSandbox: true }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.equal(meta.m4_tenant_id, SANDBOX_TENANT);
  assert.equal(meta.m4_purpose, "sandbox_grant_funding");
  const plain = await prepaidPaymentMetadata(
    { app: "app_public", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  );
  assert.deepEqual([plain.m4_tenant_id, plain.m4_purpose], [ACTOR.tenantId, "developer_grant_funding"]);
});

test("an end user the worker will never allot is refused at checkout as already allotted (409), with no route", async () => {
  const arranged = deps();
  const checkout: CheckoutRouteDeps = {
    ...checkoutOf(arranged),
    endUserRoute: (binding, externalUserId, livemode) =>
      ensureEndUserRoute(binding, externalUserId, livemode, {
        ...arranged.d,
        allot: async () => {
          throw new EndUserAlreadyAllotted("actor already allotted");
        },
      }),
  };
  const err = await prepaidPaymentMetadata(
    { app: "app_public", payer: { externalUserId: "user_1" }, livemode: true, amountUsdMicros: 5_000_000n },
    checkout,
  ).catch((e) => e);
  assert.ok(err instanceof PaymentRouteError && err.code === "already_allotted" && err.status === 409);
  assert.equal(arranged.repository.rows.size, 0);
});

test("an owner's OpenMeter top-up is refused once their wallet has started moving", async (t) => {
  const arranged = deps();
  const checkout: CheckoutRouteDeps = { ...checkoutOf(arranged), loadBinding: async () => null };
  const input = { app: "app_om", payer: { ownerUserId: "owner_1" }, livemode: true, amountUsdMicros: 5_000_000n };
  assert.equal((await prepaidPaymentMetadata(input, checkout)).pymthouse_credit_authority, "openmeter");
  movingOwners.add("owner_1");
  t.after(() => movingOwners.delete("owner_1"));
  const err = await prepaidPaymentMetadata(input, checkout).catch((e) => e);
  assert.ok(err instanceof PaymentRouteError && err.code === "wallet_moved" && err.status === 409);
  const endUser = await prepaidPaymentMetadata({ ...input, payer: { externalUserId: "owner_1" } }, checkout);
  assert.equal(endUser.pymthouse_credit_authority, "openmeter", "an end user's own top-up is not the owner's wallet");
});
