import assert from "node:assert/strict";
import test from "node:test";

import {
  migrateAppUserBalance,
  moveAppUserBalanceOnUse,
  noteLateOpenMeterCredit,
  migrateUnfinishedAppUserBalances,
  type AppUserBalanceMigration,
  type AppUserBalanceMigrationDeps,
  type AppUserBalanceMigrationStore,
  type UserApp,
} from "@/lib/clearinghouse/app-user-balance-migration";
import { PlatformGrantError } from "@/lib/clearinghouse/platform-grant";
import type { AppUserWalletReading } from "@/lib/openmeter/app-user-wallet-reading";

const FLIPPED = new Date("2026-12-07T03:00:00Z");
const QUIET_MS = 15 * 60_000;
const AFTER_QUIET = new Date(FLIPPED.getTime() + QUIET_MS);

function memoryStore(): AppUserBalanceMigrationStore & { rows: Map<string, AppUserBalanceMigration> } {
  const rows = new Map<string, AppUserBalanceMigration>();
  const byId = (id: string) => {
    const row = [...rows.values()].find((r) => r.id === id);
    if (!row) throw new Error(`no row ${id}`);
    return row;
  };
  const put = (row: AppUserBalanceMigration) => {
    rows.set(`${row.appId}|${row.externalUserId}`, row);
    return row;
  };
  return {
    rows,
    find: async (appId, externalUserId) => rows.get(`${appId}|${externalUserId}`) ?? null,
    open: async ({ id, appId, externalUserId }) =>
      rows.get(`${appId}|${externalUserId}`) ??
      put({ id, appId, externalUserId, status: "enrolled", paidUsdMicros: null, freeUsdMicros: null, lastError: null }),
    snapshot: async (id, figures) => {
      const row = byId(id);
      return row.status === "enrolled" ? put({ ...row, ...figures, status: "snapshotted", lastError: null }) : row;
    },
    finish: async (id, status, lastError) => {
      const row = byId(id);
      return row.status === "enrolled" || row.status === "snapshotted" ? put({ ...row, status, lastError }) : row;
    },
    noteError: async (id, lastError) => {
      put({ ...byId(id), lastError });
    },
    enrolAll: async () => 0,
    reopen: async (id, lastError) => {
      const row = byId(id);
      return row.status === "completed" ? put({ ...row, status: "needs_operator", lastError }) : row;
    },
    countNeedingOperator: async () => [...rows.values()].filter((r) => r.status === "needs_operator").length,
    unfinished: async (limit, after) =>
      [...rows.values()]
        .filter((r) => (r.status === "enrolled" || r.status === "snapshotted") && (after === null || r.id > after))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit),
  };
}

const READ = (paid: bigint, free = 0n, pending = 0n, unknownGrantNames: string[] = []): AppUserWalletReading => ({
  kind: "read",
  balanceUsdMicros: paid + free,
  paidUsdMicros: paid,
  freeUsdMicros: free,
  pendingUsdMicros: pending,
  unknownGrantNames,
});

const LIVE_APP: UserApp = {
  appId: "app_1",
  publicClientId: "app_1",
  billingMode: "merchant",
  livemode: true,
  flip: { flippedAt: FLIPPED, livemode: true },
};

function arrange(over: Partial<AppUserBalanceMigrationDeps> = {}, userApp: UserApp | null = LIVE_APP) {
  const store = memoryStore();
  const moves: { appId: string; livemode: boolean; payerId: string; amountUsdMicros: bigint; migrationId: string }[] = [];
  const readings: AppUserWalletReading[] = [];
  let ids = 0;
  const deps: AppUserBalanceMigrationDeps = {
    now: () => AFTER_QUIET,
    quietMs: QUIET_MS,
    app: async () => userApp,
    customerKeys: async (_app, externalUserId) => [`eu_${externalUserId}`],
    readWallet: async () => readings.shift() ?? READ(7_000_000n, 2_000_000n),
    move: async (app, input) => {
      moves.push({ ...app, ...input });
    },
    store,
    newId: () => `aum_${(ids += 1)}`,
    ...over,
  };
  return { deps, store, moves, readings };
}

const APPLY = { apply: true };

test("a user's paid credit moves 1:1 into their allocation after the quiet period; free credit is dropped", async () => {
  const { deps, store, moves } = arrange();
  const result = await migrateAppUserBalance("app_1", "user_1", APPLY, deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(moves, [
    { appId: "app_1", livemode: true, payerId: "user_1", amountUsdMicros: 7_000_000n, migrationId: "aum_1" },
  ]);
  const row = store.rows.get("app_1|user_1");
  assert.deepEqual([row?.status, row?.paidUsdMicros, row?.freeUsdMicros], ["completed", 7_000_000n, 2_000_000n]);

  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, deps)).status, "completed");
  assert.equal(moves.length, 1, "a finished move is answered as it is");
});

test("a dry run reads the credit and writes nothing, before the flip too; inside the quiet period the move waits", async () => {
  const { deps, store, moves } = arrange({ now: () => FLIPPED });
  const preview = await migrateAppUserBalance("app_1", "user_1", { apply: false }, deps);
  assert.equal(preview.status, "preview");
  const unflipped = arrange({}, { ...LIVE_APP, flip: null });
  assert.equal((await migrateAppUserBalance("app_1", "user_1", { apply: false }, unflipped.deps)).status, "preview");
  const waiting = await migrateAppUserBalance("app_1", "user_1", APPLY, deps);
  assert.deepEqual(waiting, { status: "waiting", reason: "quiet_period", until: AFTER_QUIET });
  assert.deepEqual([store.rows.size, moves.length], [0, 0]);
});

test("an app not moved is blocked; a sandbox app or one billed to its owner has nothing to move", async () => {
  const blocked = async (app: UserApp | null) => migrateAppUserBalance("app_1", "user_1", APPLY, arrange({}, app).deps);
  assert.deepEqual(await blocked(null), { status: "blocked", reason: "not_found" });
  assert.deepEqual(await blocked({ ...LIVE_APP, flip: null }), { status: "blocked", reason: "app_not_moved" });
  const flippedSandbox = { ...LIVE_APP, livemode: true, flip: { flippedAt: FLIPPED, livemode: false } };
  assert.deepEqual(await blocked(flippedSandbox), { status: "nothing_to_move", reason: "sandbox" }, "the plane at the flip");
  assert.deepEqual(await blocked({ ...LIVE_APP, billingMode: "owner_rollup" }), {
    status: "nothing_to_move",
    reason: "billed_to_owner",
  });
});

test("a user with no customer completes with nothing moved", async () => {
  const { deps, store, moves, readings } = arrange();
  readings.push({ kind: "none" }, { kind: "none" });
  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, deps)).status, "completed");
  assert.equal(moves.length, 0);
  assert.equal(store.rows.get("app_1|user_1")?.paidUsdMicros, 0n);
});

test("credit still arriving waits, an unreadable wallet retries, a negative balance goes to an operator", async () => {
  const pending = arrange();
  pending.readings.push(READ(1n, 0n, 5n));
  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, pending.deps)).status, "waiting");
  assert.equal(pending.store.rows.get("app_1|user_1")?.status, "enrolled");

  const unreadable = arrange();
  unreadable.readings.push({ kind: "unreadable", detail: "konnect 502" });
  assert.deepEqual(await migrateAppUserBalance("app_1", "user_1", APPLY, unreadable.deps), { status: "retry", detail: "konnect 502" });
  assert.match(unreadable.store.rows.get("app_1|user_1")?.lastError ?? "", /konnect 502/);

  const owes = arrange();
  owes.readings.push({
    kind: "read",
    balanceUsdMicros: -3n,
    paidUsdMicros: 0n,
    freeUsdMicros: 0n,
    pendingUsdMicros: 0n,
    unknownGrantNames: [],
  });
  const result = await migrateAppUserBalance("app_1", "user_1", APPLY, owes.deps);
  assert.equal(result.status, "needs_operator");
  assert.match(owes.store.rows.get("app_1|user_1")?.lastError ?? "", /negative_balance/);
  assert.equal(owes.moves.length, 0);
});

test("the figures are frozen once: a retry credits from the row, and a changed wallet goes to an operator", async () => {
  let failing = true;
  const { deps, store, moves, readings } = arrange({
    move: async (app, input) => {
      if (failing) throw new PlatformGrantError("unavailable", "clearinghouse 503");
      moves.push({ ...app, ...input });
    },
  });
  readings.push(READ(4_000_000n));
  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, deps)).status, "retry");
  assert.equal(store.rows.get("app_1|user_1")?.status, "snapshotted");

  failing = false;
  readings.push(READ(9_000_000n));
  const result = await migrateAppUserBalance("app_1", "user_1", APPLY, deps);
  assert.equal(moves[0]?.amountUsdMicros, 4_000_000n, "credited from the frozen row, not the new reading");
  assert.equal(result.status, "needs_operator");
  assert.match(store.rows.get("app_1|user_1")?.lastError ?? "", /wallet_changed/);
});

test("a refused credit goes to an operator; one user's failure does not stop a batch", async () => {
  const refused = arrange({
    move: async () => {
      throw new PlatformGrantError("refused", "The clearinghouse refused the grant: closed");
    },
  });
  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, refused.deps)).status, "needs_operator");

  const { deps, store } = arrange();
  await store.open({ id: "aum_a", appId: "app_1", externalUserId: "user_a" });
  await store.open({ id: "aum_b", appId: "app_1", externalUserId: "user_b" });
  deps.customerKeys = async (_app: UserApp, externalUserId: string) => {
    if (externalUserId === "user_a") throw new Error("db blip");
    return [`eu_${externalUserId}`];
  };
  const batch = await migrateUnfinishedAppUserBalances({ limit: 2, after: null }, deps);
  assert.deepEqual(
    batch.results.map((r) => [r.externalUserId, r.result.status]),
    [
      ["user_a", "retry"],
      ["user_b", "completed"],
    ],
  );
  assert.equal(batch.next, "aum_b");
});

test("moving on use carries the move on and never throws", async (t) => {
  const { deps, moves } = arrange();
  await moveAppUserBalanceOnUse({ developerAppId: "app_1", externalUserId: "user_1" }, deps);
  assert.equal(moves.length, 1);
  t.mock.method(console, "error", () => undefined);
  const broken = arrange({
    app: async () => {
      throw new Error("db down");
    },
  });
  await moveAppUserBalanceOnUse({ developerAppId: "app_1", externalUserId: "user_1" }, broken.deps);
});

test("credit from unknown grant sources goes to an operator instead of being dropped as free", async () => {
  const { deps, store, moves, readings } = arrange();
  readings.push(READ(2_000_000n, 3_000_000n, 0n, ["legacy credit"]));
  assert.equal((await migrateAppUserBalance("app_1", "user_1", APPLY, deps)).status, "needs_operator");
  assert.match(store.rows.get("app_1|user_1")?.lastError ?? "", /unknown_grant_sources: legacy credit/);
  assert.equal(moves.length, 0);
});

test("an error that is not a refusal is recorded and retried", async () => {
  const { deps, store } = arrange({
    move: async () => {
      throw new Error("db blip");
    },
  });
  assert.deepEqual(await migrateAppUserBalance("app_1", "user_1", APPLY, deps), { status: "retry", detail: "db blip" });
  assert.equal(store.rows.get("app_1|user_1")?.lastError, "db blip");
});

test("OpenMeter credit landing after a user's move completed hands the move to an operator", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const { deps, store } = arrange();
  await migrateAppUserBalance("app_1", "user_1", APPLY, deps);
  const late = { app: "app_1", externalUserId: "user_1", reference: "cs_late", created: true };
  await noteLateOpenMeterCredit(late, deps);
  const row = store.rows.get("app_1|user_1");
  assert.equal(row?.status, "needs_operator");
  assert.match(row?.lastError ?? "", /late_credit: cs_late/);
});

test("late credit for a user with no move yet enrols them; an open move is left to its snapshot and check", async () => {
  const { deps, store } = arrange();
  await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_new", reference: "pi_1", created: true }, deps);
  assert.equal(store.rows.get("app_1|user_new")?.status, "enrolled");
  await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_new", reference: "pi_2", created: true }, deps);
  assert.equal(store.rows.get("app_1|user_new")?.status, "enrolled");
});

test("late credit is ignored for apps whose users do not move, and never throws", async (t) => {
  for (const app of [
    { ...LIVE_APP, flip: null },
    { ...LIVE_APP, billingMode: "owner_rollup" as const },
    { ...LIVE_APP, flip: { flippedAt: FLIPPED, livemode: false } },
  ]) {
    const { deps, store } = arrange({}, app);
    await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_1", reference: "pi_1", created: true }, deps);
    assert.equal(store.rows.size, 0);
  }
  t.mock.method(console, "error", () => undefined);
  const broken = arrange({
    app: async () => {
      throw new Error("db down");
    },
  });
  await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_1", reference: "pi_1", created: true }, broken.deps);
});

test("a repeated grant credited nothing, so it notes no late credit", async () => {
  const { deps, store } = arrange();
  await migrateAppUserBalance("app_1", "user_1", APPLY, deps);
  await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_1", reference: "cs_again", created: false }, deps);
  assert.equal(store.rows.get("app_1|user_1")?.status, "completed");
  await noteLateOpenMeterCredit({ app: "app_1", externalUserId: "user_new", reference: "pi_9", created: false }, deps);
  assert.equal(store.rows.has("app_1|user_new"), false);
});
