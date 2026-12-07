import assert from "node:assert/strict";
import test from "node:test";

import {
  migrateApp,
  migrateUnfinishedApps,
  type AppMigration,
  type AppMigrationDeps,
  type AppMigrationStore,
  type MovableApp,
} from "@/lib/clearinghouse/app-migration";

const T0 = new Date("2026-12-07T03:00:00Z");

function memoryStore(): AppMigrationStore & { rows: Map<string, AppMigration> } {
  const rows = new Map<string, AppMigration>();
  const get = (appId: string) => {
    const row = rows.get(appId);
    if (!row) throw new Error(`no row ${appId}`);
    return row;
  };
  return {
    rows,
    find: async (appId) => rows.get(appId) ?? null,
    open: async ({ appId, flippedAt, livemode }) => {
      if (!rows.has(appId)) {
        rows.set(appId, { appId, status: "flipped", flippedAt, livemode, subscriptionsCancelledAt: null, lastError: null });
      }
      return get(appId);
    },
    subscriptionsCancelled: async (appId, at) => {
      const row = get(appId);
      if (row.status === "flipped") rows.set(appId, { ...row, subscriptionsCancelledAt: at, lastError: null });
      return get(appId);
    },
    complete: async (appId) => {
      const row = get(appId);
      if (row.status === "flipped") rows.set(appId, { ...row, status: "completed", lastError: null });
      return get(appId);
    },
    noteError: async (appId, lastError) => {
      rows.set(appId, { ...get(appId), lastError });
    },
    unfinished: async (limit, after) =>
      [...rows.values()]
        .filter((row) => row.status === "flipped" && (after === null || row.appId > after))
        .sort((a, b) => a.appId.localeCompare(b.appId))
        .slice(0, limit),
  };
}

function merchantApp(over: Partial<MovableApp> = {}): MovableApp {
  return {
    appId: "app_1",
    publicClientId: "app_1",
    ownerId: "owner_1",
    onClearinghouse: false,
    isPlatformDefault: false,
    billingMode: "merchant",
    livemode: true,
    ...over,
  };
}

function arrange(app: MovableApp | null = merchantApp(), over: Partial<AppMigrationDeps> = {}) {
  const store = memoryStore();
  const flips: string[] = [];
  const ended: string[] = [];
  const enrolled: string[] = [];
  let current = app;
  const deps: AppMigrationDeps = {
    now: () => T0,
    loadApp: async () => current,
    flip: async (appId) => {
      flips.push(appId);
      if (current) current = { ...current, onClearinghouse: true };
    },
    enrolUsers: async (appId) => {
      enrolled.push(appId);
      return 2;
    },
    customers: async () => ["cus_paid", "cus_starter"],
    endPlans: async (_app, customerId) => {
      ended.push(customerId);
      return customerId === "cus_paid" ? 1 : 0;
    },
    store,
    ...over,
  };
  return { deps, store, flips, ended, enrolled };
}

const APPLY = { apply: true, adminId: "admin_1" };

test("a dry run says what the move would look at and writes nothing", async () => {
  const { deps, store, flips, ended } = arrange();
  const result = await migrateApp("app_1", { apply: false, adminId: null }, deps);
  assert.equal(result.status, "preview");
  assert.equal(result.status === "preview" && result.customers, 2);
  assert.deepEqual([store.rows.size, flips.length, ended.length], [0, 0, 0]);
});

test("a merchant app flips, records the flip, and ended its users' paid plans at period end", async () => {
  const { deps, store, flips, ended, enrolled } = arrange();
  const result = await migrateApp("app_1", APPLY, deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(enrolled, ["app_1"], "its users are enrolled for their balances to move");
  assert.equal(result.status === "completed" && result.plansEnded, 1);
  assert.deepEqual(flips, ["app_1"]);
  assert.deepEqual(ended, ["cus_paid", "cus_starter"]);
  const row = store.rows.get("app_1");
  assert.deepEqual([row?.status, row?.flippedAt, row?.livemode, row?.subscriptionsCancelledAt], ["completed", T0, true, T0]);

  const again = await migrateApp("app_1", APPLY, deps);
  assert.equal(again.status, "completed");
  assert.deepEqual([flips.length, ended.length], [1, 2], "a finished move is answered as it is");
});

test("apps whose users are billed to the owner flip without looking at any plan", async () => {
  for (const billingMode of ["owner_rollup", null] as const) {
    const { deps, ended, flips, enrolled } = arrange(merchantApp({ billingMode, livemode: null }));
    assert.equal((await migrateApp("app_1", APPLY, deps)).status, "completed");
    assert.deepEqual([flips.length, ended.length, enrolled.length], [1, 0, 0]);
  }
});

test("an app already on the clearinghouse is recorded, not flipped again", async () => {
  const { deps, flips, store } = arrange(merchantApp({ onClearinghouse: true }));
  assert.equal((await migrateApp("app_1", APPLY, deps)).status, "completed");
  assert.equal(flips.length, 0);
  assert.equal(store.rows.get("app_1")?.status, "completed");
});

test("a plan that cannot be cancelled leaves the step for the next run, which repeats it", async () => {
  let failing = true;
  const { deps, store, flips, ended } = arrange(merchantApp(), {
    endPlans: async (_app, customerId) => {
      ended.push(customerId);
      if (failing && customerId === "cus_paid") throw new Error("konnect 502");
      return 0;
    },
  });
  const first = await migrateApp("app_1", APPLY, deps);
  assert.equal(first.status, "retry");
  assert.match(first.status === "retry" ? first.detail : "", /cus_paid: konnect 502/);
  assert.equal(store.rows.get("app_1")?.status, "flipped");
  assert.equal(store.rows.get("app_1")?.subscriptionsCancelledAt, null);
  assert.match(store.rows.get("app_1")?.lastError ?? "", /konnect 502/);

  failing = false;
  const batch = await migrateUnfinishedApps({ limit: 10, after: null, adminId: null }, deps);
  assert.deepEqual(batch.results.map((r) => [r.appId, r.result.status]), [["app_1", "completed"]]);
  assert.equal(flips.length, 1, "flipped once");
  assert.equal(store.rows.get("app_1")?.flippedAt, T0, "the quiet period keeps its start");
});

test("the platform default app and unknown apps are not moved here", async () => {
  assert.deepEqual(await migrateApp("x", APPLY, arrange(null).deps), { status: "blocked", reason: "not_found" });
  const platform = arrange(merchantApp({ isPlatformDefault: true }));
  assert.deepEqual(await migrateApp("app_1", APPLY, platform.deps), { status: "blocked", reason: "platform_default" });
  assert.equal(platform.flips.length, 0);
});

test("one app's failure does not stop a batch", async () => {
  const { deps, store } = arrange();
  for (const appId of ["app_a", "app_b"]) await store.open({ appId, flippedAt: T0, livemode: true, createdBy: null });
  deps.loadApp = async (appId) => {
    if (appId === "app_a") throw new Error("db blip");
    return merchantApp({ appId, publicClientId: appId, onClearinghouse: true });
  };
  const batch = await migrateUnfinishedApps({ limit: 2, after: null, adminId: null }, deps);
  assert.deepEqual(batch.results.map((r) => [r.appId, r.result.status]), [["app_a", "retry"], ["app_b", "completed"]]);
  assert.equal(batch.next, "app_b");
});

test("customers that cannot be listed leave the step for the next run", async () => {
  const { deps, store, ended } = arrange(merchantApp(), {
    customers: async () => {
      throw new Error("konnect 503");
    },
  });
  const result = await migrateApp("app_1", APPLY, deps);
  assert.equal(result.status, "retry");
  assert.match(result.status === "retry" ? result.detail : "", /customers not listed: konnect 503/);
  assert.equal(store.rows.get("app_1")?.subscriptionsCancelledAt, null);
  assert.equal(ended.length, 0);
});

test("a sandbox merchant app enrols no one: its users' balances start at $0", async () => {
  const { deps, enrolled, ended } = arrange(merchantApp({ livemode: false }));
  assert.equal((await migrateApp("app_1", APPLY, deps)).status, "completed");
  assert.deepEqual([enrolled.length, ended.length], [0, 2], "its plans still end");
});

test("users that cannot be enrolled leave the move for the next run", async () => {
  const { deps, store, ended } = arrange(merchantApp(), {
    enrolUsers: async () => {
      throw new Error("db blip");
    },
  });
  const result = await migrateApp("app_1", APPLY, deps);
  assert.equal(result.status, "retry");
  assert.match(store.rows.get("app_1")?.lastError ?? "", /users not enrolled: db blip/);
  assert.equal(ended.length, 0);
});
