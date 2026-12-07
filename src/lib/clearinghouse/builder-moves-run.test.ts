import assert from "node:assert/strict";
import test from "node:test";

import type { AppMigrationResult, MovableApp } from "@/lib/clearinghouse/app-migration";
import {
  BuilderMovesRunError,
  builderMovesNeedingAttention,
  runBuilderMoves,
  type BuilderMovesOptions,
  type BuilderMovesRunDeps,
  type DefaultAppState,
} from "@/lib/clearinghouse/builder-moves-run";
import type { PromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";
import type { WalletMigration, WalletMigrationResult } from "@/lib/clearinghouse/wallet-migration";

const T0 = new Date("2026-12-07T07:00:00Z");
const QUIET_UNTIL = new Date("2026-12-07T07:15:00Z");
const ADMIN = "admin_1";

const ON_OPENMETER: DefaultAppState = { appId: "app_default", onClearinghouse: false, livemode: false };

function app(appId: string, billingMode: MovableApp["billingMode"]): MovableApp {
  return {
    appId,
    publicClientId: appId,
    ownerId: "builder_1",
    onClearinghouse: false,
    isPlatformDefault: false,
    billingMode,
    livemode: null,
  };
}

const APP_MOVED: AppMigrationResult = {
  status: "completed",
  migration: { appId: "app_own", status: "completed", flippedAt: T0, livemode: null, subscriptionsCancelledAt: T0, lastError: null },
  plansEnded: 0,
};

function walletRow(payerId: string): WalletMigration {
  return {
    id: `owm_${payerId}`,
    payerId,
    livemode: true,
    status: "completed",
    quiescedAt: T0,
    paidUsdMicros: 0n,
    freeUsdMicros: 150_000_000n,
    trialUsdMicros: 1_000_000n,
    starterUsdMicros: 1_000_000n,
    lastError: null,
  };
}

const PROMO: PromoEntry = {
  id: "promo_1",
  livemode: true,
  kind: "fund",
  payerId: null,
  amountUsdMicros: 1_100_000_000n,
  operationRef: "promo-grant:v1:h:x",
  status: "applied",
  note: "note",
  createdBy: ADMIN,
  lastError: null,
  createdAt: T0,
};

const LIVE_RUN: BuilderMovesOptions = {
  apply: true,
  adminId: ADMIN,
  livemode: true,
  payerIds: null,
  promo: { amountUsdMicros: 1_100_000_000n, key: "default-app-move" },
};

function arrange(over: Partial<BuilderMovesRunDeps> = {}) {
  let clock = T0.getTime();
  const calls: string[] = [];
  const slept: number[] = [];
  const quieted = new Set<string>();
  const deps: BuilderMovesRunDeps = {
    now: () => new Date(clock),
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    isAdmin: async (userId) => userId === ADMIN,
    defaultApp: async () => ON_OPENMETER,
    setPlane: async (appId, livemode) => {
      calls.push(`plane ${appId} ${livemode}`);
    },
    flip: async (appId) => {
      calls.push(`flip ${appId}`);
    },
    enrol: async () => {
      calls.push("enrol");
      return { status: "enrolled", count: 2 };
    },
    fundPromo: async ({ amountUsdMicros, key }) => {
      calls.push(`promo ${amountUsdMicros} ${key}`);
      return { status: "funded", entry: PROMO };
    },
    unfinishedPayers: async () => ["builder_1", "builder_2"],
    appsOnOpenMeter: async (payerId) => (payerId === "builder_1" ? ["app_own"] : ["app_shop"]),
    moveApp: async (appId, apply) => {
      calls.push(`app ${appId} ${apply}`);
      if (apply) return APP_MOVED;
      return { status: "preview", app: app(appId, appId === "app_shop" ? "merchant" : "owner_rollup"), customers: 0 };
    },
    moveWallet: async (payerId, apply): Promise<WalletMigrationResult> => {
      calls.push(`wallet ${payerId} ${apply}`);
      if (!quieted.has(payerId)) {
        quieted.add(payerId);
        return { status: "waiting", reason: "quiet_period", until: QUIET_UNTIL };
      }
      return { status: "completed", migration: walletRow(payerId) };
    },
    ...over,
  };
  return { deps, calls, slept };
}

test("runBuilderMoves refuses a user who is not an admin", async () => {
  const { deps } = arrange();
  await assert.rejects(runBuilderMoves({ ...LIVE_RUN, adminId: "someone" }, deps), BuilderMovesRunError);
});

test("a dry run before the flip only reads the default app", async () => {
  const { deps, calls } = arrange();
  const report = await runBuilderMoves({ ...LIVE_RUN, apply: false }, deps);
  assert.deepEqual(report.defaultApp, { status: "preview", state: ON_OPENMETER, setsPlane: true, flips: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(report.wallets, []);
  assert.equal(builderMovesNeedingAttention(report), 0);
});

test("applied, it moves the default app, the builders' own apps, then their wallets after the quiet period", async () => {
  const { deps, calls, slept } = arrange();
  const report = await runBuilderMoves(LIVE_RUN, deps);

  assert.deepEqual(calls.slice(0, 4), ["plane app_default true", "flip app_default", "enrol", "promo 1100000000 default-app-move"]);
  assert.equal(report.defaultApp.status, "moved");
  // builder_1's own app is billed to them, so it flips; builder_2's merchant app is left to the app run.
  assert.deepEqual(
    report.apps.map(({ payerId, appId, result }) => [payerId, appId, result.status]),
    [
      ["builder_1", "app_own", "completed"],
      ["builder_2", "app_shop", "skipped"],
    ],
  );
  assert.ok(!calls.includes("app app_shop true"));
  // Only builder_1's wallet moves: it waits out the quiet period once, then completes.
  assert.deepEqual(report.wallets.map(({ payerId, result }) => [payerId, result.status]), [["builder_1", "completed"]]);
  assert.deepEqual(slept, [15 * 60_000]);
  assert.equal(builderMovesNeedingAttention(report), 1);
});

test("the plane is left alone when the default app is already on it", async () => {
  const { deps, calls } = arrange({ defaultApp: async () => ({ ...ON_OPENMETER, livemode: true }) });
  await runBuilderMoves({ ...LIVE_RUN, payerIds: [] }, deps);
  assert.ok(!calls.some((call) => call.startsWith("plane")));
  assert.ok(calls.includes("flip app_default"));
});

test("a default app already on the clearinghouse on the other plane is not touched", async () => {
  const { deps, calls } = arrange({ defaultApp: async () => ({ ...ON_OPENMETER, onClearinghouse: true, livemode: false }) });
  const report = await runBuilderMoves(LIVE_RUN, deps);
  assert.equal(report.defaultApp.status, "blocked");
  assert.deepEqual(calls, []);
  assert.equal(builderMovesNeedingAttention(report), 1);
});

test("a default app already on the clearinghouse is enrolled again and its builders moved", async () => {
  const { deps, calls } = arrange({ defaultApp: async () => ({ ...ON_OPENMETER, onClearinghouse: true, livemode: true }) });
  const report = await runBuilderMoves({ ...LIVE_RUN, promo: null, payerIds: ["builder_1"] }, deps);
  assert.ok(!calls.some((call) => call.startsWith("plane") || call.startsWith("flip") || call.startsWith("promo")));
  assert.ok(calls.includes("enrol"));
  assert.deepEqual(report.wallets.map(({ result }) => result.status), ["completed"]);
});

test("an enrolment the default app refuses stops the run", async () => {
  const { deps, calls } = arrange({ enrol: async () => ({ status: "blocked", reason: "no_plane" }) });
  const report = await runBuilderMoves(LIVE_RUN, deps);
  assert.deepEqual(report.defaultApp, { status: "blocked", reason: "not_enrolled", detail: "no_plane" });
  assert.ok(!calls.some((call) => call.startsWith("wallet")));
});

test("a promo the clearinghouse refuses is reported, and the builders still move", async () => {
  const { deps } = arrange({ fundPromo: async () => ({ status: "failed", detail: "refused" }) });
  const report = await runBuilderMoves({ ...LIVE_RUN, payerIds: ["builder_1"] }, deps);
  assert.equal(report.defaultApp.status === "moved" && report.defaultApp.promo?.status, "failed");
  assert.deepEqual(report.wallets.map(({ result }) => result.status), ["completed"]);
  assert.equal(builderMovesNeedingAttention(report), 1);
});

test("a short promo waits for a person, and a retry is tried again a minute later", async () => {
  let tries = 0;
  const { deps, slept } = arrange({
    appsOnOpenMeter: async () => [],
    moveWallet: async (payerId): Promise<WalletMigrationResult> => {
      if (payerId === "builder_1") return { status: "waiting", reason: "promo_short", until: null };
      tries += 1;
      return tries === 1 ? { status: "retry", detail: "clearinghouse down" } : { status: "completed", migration: walletRow(payerId) };
    },
  });
  const report = await runBuilderMoves(LIVE_RUN, deps);
  assert.deepEqual(
    report.wallets.map(({ payerId, result }) => [payerId, result.status]),
    [
      ["builder_1", "waiting"],
      ["builder_2", "completed"],
    ],
  );
  assert.deepEqual(slept, [60_000]);
  assert.equal(builderMovesNeedingAttention(report), 1);
});

test("a dry run after the flip previews each builder's apps and wallet without writing", async () => {
  const { deps, calls } = arrange({ defaultApp: async () => ({ ...ON_OPENMETER, onClearinghouse: true, livemode: true }) });
  const report = await runBuilderMoves({ ...LIVE_RUN, apply: false, payerIds: ["builder_1"] }, deps);
  assert.deepEqual(calls, ["app app_own false", "wallet builder_1 false"]);
  assert.equal(report.defaultApp.status, "preview");
});
