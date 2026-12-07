import assert from "node:assert/strict";
import test from "node:test";

import type { AppMigration, AppMigrationResult, MovableApp } from "@/lib/clearinghouse/app-migration";
import {
  AppMovesRunError,
  needsAttention,
  runAppMoves,
  type AppMovesRunDeps,
} from "@/lib/clearinghouse/app-moves-run";
import type {
  AppUserBalanceMigration,
  AppUserBalanceMigrationResult,
} from "@/lib/clearinghouse/app-user-balance-migration";
import type { AppUserWalletReading } from "@/lib/openmeter/app-user-wallet-reading";

const T0 = new Date("2026-12-07T03:00:00Z");
const QUIET_UNTIL = new Date("2026-12-07T03:15:00Z");

const MOVED: AppMigration = {
  appId: "app_1",
  status: "completed",
  flippedAt: T0,
  livemode: true,
  subscriptionsCancelledAt: T0,
  lastError: null,
};
const COMPLETED: AppMigrationResult = { status: "completed", migration: MOVED, plansEnded: 0 };
const MERCHANT: MovableApp = {
  appId: "app_1",
  publicClientId: "app_1",
  ownerId: "owner_1",
  onClearinghouse: false,
  isPlatformDefault: false,
  billingMode: "merchant",
  livemode: true,
};
const PREVIEW: AppMigrationResult = { status: "preview", app: MERCHANT, customers: 1 };
const ADMIN = "admin_1";

function row(externalUserId: string, paid: bigint): AppUserBalanceMigration {
  return {
    id: `aum_${externalUserId}`,
    appId: "app_1",
    externalUserId,
    status: "completed",
    paidUsdMicros: paid,
    freeUsdMicros: 0n,
    lastError: null,
  };
}

function wallet(paid: bigint, pending = 0n): AppUserWalletReading {
  return {
    kind: "read",
    balanceUsdMicros: paid,
    paidUsdMicros: paid,
    freeUsdMicros: 0n,
    pendingUsdMicros: pending,
    unknownGrantNames: [],
  };
}

function arrange(over: Partial<AppMovesRunDeps> = {}) {
  let clock = T0.getTime();
  const calls: string[] = [];
  const slept: number[] = [];
  const deps: AppMovesRunDeps = {
    now: () => new Date(clock),
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    isAdmin: async (userId) => userId === ADMIN,
    moveApp: async (appId, apply) => {
      calls.push(`app ${appId} ${apply}`);
      return apply ? COMPLETED : PREVIEW;
    },
    usersOf: async () => ["user_1"],
    moveUser: async (_appId, externalUserId, apply) => {
      calls.push(`user ${externalUserId} ${apply}`);
      return apply
        ? { status: "completed", migration: row(externalUserId, 5n) }
        : { status: "preview", wallet: wallet(5n), migration: row(externalUserId, 5n) };
    },
    ...over,
  };
  return { deps, calls, slept, at: () => new Date(clock) };
}

test("a dry run reads each app and each user, and moves nothing", async () => {
  const { deps, calls } = arrange({
    moveApp: async (appId, apply) => {
      calls.push(`app ${appId} ${apply}`);
      return appId === "missing" ? { status: "blocked", reason: "not_found" } : PREVIEW;
    },
  });
  const report = await runAppMoves({ appIds: ["app_1", "missing"], apply: false, adminId: ADMIN }, deps);
  assert.deepEqual(calls, ["app app_1 false", "app missing false", "user user_1 false"]);
  assert.deepEqual(
    report.users.map((u) => u.result.status),
    ["preview"],
  );
  assert.deepEqual(report.lateCredit, []);
});

test("applied, an app moves, then its users wait out the quiet period, retry, and are checked", async () => {
  const answers: AppUserBalanceMigrationResult[] = [
    { status: "waiting", reason: "quiet_period", until: QUIET_UNTIL },
    { status: "retry", detail: "clearinghouse 503" },
    { status: "completed", migration: row("user_1", 5n) },
  ];
  const { deps, calls, at } = arrange({
    moveUser: async (_appId, externalUserId, apply) => {
      calls.push(`user ${externalUserId} ${apply}`);
      if (apply) return answers.shift()!;
      return { status: "preview", wallet: wallet(5n), migration: row(externalUserId, 5n) };
    },
  });
  const report = await runAppMoves({ appIds: ["app_1"], apply: true, adminId: ADMIN }, deps);
  assert.deepEqual(calls, [
    "app app_1 false",
    "app app_1 true",
    "user user_1 true",
    "user user_1 true",
    "user user_1 true",
    "user user_1 false",
  ]);
  assert.equal(at().getTime(), QUIET_UNTIL.getTime() + 60_000, "waited to the quiet period's end, then a minute");
  assert.deepEqual(
    report.users.map((u) => u.result.status),
    ["completed"],
  );
});

test("an app that keeps answering retry is reported, and its users are not moved", async () => {
  const flipped = { ...MOVED, status: "flipped" as const };
  const { deps, calls } = arrange({
    moveApp: async (appId, apply) => {
      calls.push(`app ${appId} ${apply}`);
      return apply ? { status: "retry", detail: "konnect 502", migration: flipped } : PREVIEW;
    },
  });
  const report = await runAppMoves({ appIds: ["app_1"], apply: true, adminId: ADMIN }, deps);
  assert.deepEqual(calls, ["app app_1 false", "app app_1 true", "app app_1 true", "app app_1 true"]);
  assert.deepEqual([report.apps[0]?.result.status, report.users.length], ["retry", 0]);
  assert.equal(needsAttention(report), 1);
});

test("a user still waiting after the last pass is reported as waiting", async () => {
  const { deps } = arrange({
    moveUser: async (_appId, externalUserId, apply) =>
      apply
        ? { status: "waiting", reason: "credit_pending", until: null }
        : { status: "preview", wallet: wallet(5n, 1n), migration: null },
  });
  const report = await runAppMoves({ appIds: ["app_1"], apply: true, adminId: ADMIN }, deps);
  assert.deepEqual(
    report.users.map((u) => [u.externalUserId, u.result.status]),
    [["user_1", "waiting"]],
  );
  assert.deepEqual(report.lateCredit, [], "only a completed move has late credit");
  assert.equal(needsAttention(report), 1);
});

test("credit that reached OpenMeter after a completed move is listed for an operator", async () => {
  const { deps } = arrange({
    usersOf: async () => ["same", "more_paid", "pending", "unreadable"],
    moveUser: async (_appId, externalUserId) => {
      const now: Record<string, AppUserWalletReading> = {
        same: wallet(5n),
        more_paid: wallet(8n),
        pending: wallet(5n, 2n),
        unreadable: { kind: "unreadable", detail: "konnect 502" },
      };
      return { status: "preview", wallet: now[externalUserId]!, migration: row(externalUserId, 5n) };
    },
  });
  const report = await runAppMoves({ appIds: ["app_1"], apply: false, adminId: ADMIN }, deps);
  assert.deepEqual(report.lateCredit, [
    { appId: "app_1", externalUserId: "more_paid", frozenPaidUsdMicros: 5n, paidUsdMicros: 8n, pendingUsdMicros: 0n },
    { appId: "app_1", externalUserId: "pending", frozenPaidUsdMicros: 5n, paidUsdMicros: 5n, pendingUsdMicros: 2n },
  ]);
  assert.deepEqual(report.unchecked, [{ appId: "app_1", externalUserId: "unreadable", detail: "konnect 502" }]);
  assert.equal(needsAttention(report), 3);
});

test("the run refuses an admin id that is not a PymtHouse admin, before reading anything", async () => {
  const { deps, calls } = arrange();
  await assert.rejects(runAppMoves({ appIds: ["app_1"], apply: true, adminId: "typo" }, deps), AppMovesRunError);
  assert.deepEqual(calls, []);
});

test("an app billed to its owner is skipped: it waits for its owner's wallet move", async () => {
  const { deps, calls } = arrange({
    moveApp: async (appId, apply) => {
      calls.push(`app ${appId} ${apply}`);
      return { status: "preview", app: { ...MERCHANT, billingMode: "owner_rollup" }, customers: 0 };
    },
  });
  const report = await runAppMoves({ appIds: ["app_1"], apply: true, adminId: ADMIN }, deps);
  assert.deepEqual(calls, ["app app_1 false"]);
  assert.deepEqual(report.apps, [{ appId: "app_1", result: { status: "skipped", reason: "billed_to_owner" } }]);
  assert.equal(needsAttention(report), 0);
});
