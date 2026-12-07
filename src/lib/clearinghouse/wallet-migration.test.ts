import assert from "node:assert/strict";
import test from "node:test";

import { PlatformGrantError } from "@/lib/clearinghouse/platform-grant";
import {
  enrolOwnerWallets,
  migrateOwnerWallet,
  migrateUnfinishedOwnerWallets,
  type OwnedApp,
  type WalletMigration,
  type WalletMigrationDeps,
  type WalletMigrationStore,
} from "@/lib/clearinghouse/wallet-migration";
import type { OwnerWalletReading } from "@/lib/openmeter/owner-wallet-reading";

const APP = { developerAppId: "dev_default", publicClientId: "app_default" };
const QUIET_MS = 15 * 60_000;
const T0 = new Date("2026-12-07T00:00:00Z");

function memoryStore(): WalletMigrationStore & { rows: Map<string, WalletMigration> } {
  const rows = new Map<string, WalletMigration>();
  const byPayer = (payerId: string, livemode: boolean) =>
    [...rows.values()].find((row) => row.payerId === payerId && row.livemode === livemode) ?? null;
  const update = (id: string, patch: Partial<WalletMigration>) => {
    const row = { ...rows.get(id)!, ...patch };
    rows.set(id, row);
    return row;
  };
  return {
    rows,
    find: async (payerId, livemode) => byPayer(payerId, livemode),
    open: async ({ id, payerId, livemode }) => {
      const found = byPayer(payerId, livemode);
      if (found) return found;
      const row: WalletMigration = {
        id,
        payerId,
        livemode,
        status: "enrolled",
        quiescedAt: null,
        paidUsdMicros: null,
        freeUsdMicros: null,
        trialUsdMicros: null,
        starterUsdMicros: null,
        lastError: null,
      };
      rows.set(id, row);
      return row;
    },
    markQuiesced: async (id, at) => (rows.get(id)!.quiescedAt ? rows.get(id)! : update(id, { quiescedAt: at })),
    snapshot: async (id, figures) =>
      rows.get(id)!.status === "enrolled" ? update(id, { ...figures, status: "snapshotted", lastError: null }) : rows.get(id)!,
    recordStarter: async (id, amount) => update(id, { starterUsdMicros: amount }),
    finish: async (id, status, lastError) =>
      rows.get(id)!.status === "enrolled" || rows.get(id)!.status === "snapshotted" ? update(id, { status, lastError }) : rows.get(id)!,
    release: async (id) => {
      if (rows.get(id)?.status === "enrolled") rows.delete(id);
    },
    noteError: async (id, lastError) => {
      update(id, { lastError });
    },
    enrolAll: async () => 0,
    unfinished: async (livemode, limit, after) =>
      [...rows.values()]
        .filter((row) => row.livemode === livemode && (row.status === "enrolled" || row.status === "snapshotted"))
        .filter((row) => after === null || row.payerId > after)
        .sort((a, b) => a.payerId.localeCompare(b.payerId))
        .slice(0, limit),
  };
}

const starterWallet = (over: Partial<Extract<OwnerWalletReading, { kind: "read" }>> = {}): OwnerWalletReading => ({
  kind: "read",
  balanceUsdMicros: 12_000_000n,
  paidUsdMicros: 12_000_000n,
  freeUsdMicros: 0n,
  pendingUsdMicros: 0n,
  trialUsdMicros: 2_000_000n,
  plan: "starter",
  ...over,
});

function arrange(over: Partial<WalletMigrationDeps> & { wallet?: OwnerWalletReading; owned?: OwnedApp[] } = {}) {
  let now = T0;
  let wallet: OwnerWalletReading = over.wallet ?? starterWallet();
  const moves: { payerId: string; amountUsdMicros: bigint; migrationId: string }[] = [];
  const starters: [string, bigint][] = [];
  const frees: { payerId: string; amountUsdMicros: bigint; migrationId: string }[] = [];
  const reads: string[] = [];
  const store = memoryStore();
  let ids = 0;
  const deps: WalletMigrationDeps = {
    now: () => now,
    quietMs: QUIET_MS,
    builderApp: async () => APP,
    livemode: async () => false,
    ownedApps: async () => over.owned ?? [],
    readWallet: async ({ payerId }) => {
      reads.push(payerId);
      return wallet;
    },
    // Agents get none; builders the trial left, up to $5.
    starterCredit: async (payerId, trial) => {
      if (payerId.startsWith("agent_")) return 0n;
      return trial < 5_000_000n ? trial : 5_000_000n;
    },
    ensureAccount: async (_app, payerId) => !payerId.endsWith("_suspended"),
    move: async (input) => {
      moves.push(input);
    },
    drawStarter: async (payerId, amount) => {
      starters.push([payerId, amount]);
      return { amountUsdMicros: amount };
    },
    drawFree: async (input) => {
      frees.push(input);
    },
    store,
    newId: () => `mig_${++ids}`,
    ...over,
  };
  return {
    deps,
    store,
    moves,
    starters,
    frees,
    reads,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    setWallet: (next: OwnerWalletReading) => {
      wallet = next;
    },
  };
}

const APPLY = { apply: true, adminId: "admin_1" };

test("preflight blocks until the default app and every app the payer owns are on the clearinghouse", async () => {
  const offPlatform = arrange({ builderApp: async () => null });
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, offPlatform.deps), { status: "blocked", reason: "not_on_clearinghouse" });
  const noPlane = arrange({ livemode: async () => null });
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, noPlane.deps), { status: "blocked", reason: "no_plane" });
  const withApps = arrange({
    owned: [
      { publicClientId: "app_moved", onOpenMeter: false },
      { publicClientId: "app_rollup", onOpenMeter: true },
    ],
  });
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, withApps.deps), {
    status: "blocked",
    reason: "apps_on_openmeter",
    apps: ["app_rollup"],
  });
  assert.equal(withApps.store.rows.size, 0, "a blocked payer is not touched");
  const preview = await migrateOwnerWallet("builder_1", { apply: false, adminId: null }, withApps.deps);
  assert.equal(preview.status, "preview", "a dry run still reads what would move once the apps move");
  assert.deepEqual((preview as { appsOnOpenMeter: string[] }).appsOnOpenMeter, ["app_rollup"]);
});

test("a dry run reads the wallet and writes nothing", async () => {
  const { deps, store, moves, starters } = arrange();
  const result = await migrateOwnerWallet("builder_1", { apply: false, adminId: null }, deps);
  assert.deepEqual(result, { status: "preview", wallet: starterWallet(), starterUsdMicros: 2_000_000n, appsOnOpenMeter: [] });
  assert.equal(store.rows.size, 0);
  assert.equal(moves.length + starters.length, 0);
});

test("the wallet is read only after the quiet period, then moved from the frozen figures", async () => {
  const { deps, store, moves, starters, reads, advance } = arrange({
    owned: [{ publicClientId: "app_moved", onOpenMeter: false }],
  });
  const first = await migrateOwnerWallet("builder_1", APPLY, deps);
  assert.deepEqual(first, { status: "waiting", reason: "quiet_period", until: new Date(T0.getTime() + QUIET_MS) });
  advance(QUIET_MS - 1);
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, deps)).status, "waiting", "the window counts from the first call");
  assert.equal(reads.length, 0, "nothing is read while the old rail may still be settling");

  advance(1);
  const done = await migrateOwnerWallet("builder_1", APPLY, deps);
  assert.equal(done.status, "completed");
  assert.deepEqual(moves, [{ payerId: "builder_1", amountUsdMicros: 12_000_000n, migrationId: "mig_1" }]);
  assert.deepEqual(starters, [["builder_1", 2_000_000n]], "the trial left, not the full $5");
  const row = store.rows.get("mig_1")!;
  assert.equal(row.status, "completed");
  assert.equal(row.paidUsdMicros, 12_000_000n);

  assert.equal((await migrateOwnerWallet("builder_1", APPLY, deps)).status, "completed");
  assert.equal(moves.length, 1, "a completed payer is answered as it is");
});

test("a payer with no wallet has nothing to move: their row goes, and first use grants their starter", async () => {
  const { deps, store, moves, starters, advance } = arrange({ wallet: { kind: "none" } });
  await migrateOwnerWallet("builder_new", APPLY, deps);
  advance(QUIET_MS);
  assert.deepEqual(await migrateOwnerWallet("builder_new", APPLY, deps), { status: "no_wallet" });
  assert.equal(store.rows.size, 0);
  assert.equal(moves.length + starters.length, 0, "no promo is drawn for a dormant payer");
});

test("a move started on the other plane blocks this one: it is the same wallet", async () => {
  const { deps, store, moves } = arrange();
  const other = await store.open({ id: "mig_live", payerId: "builder_1", livemode: true, createdBy: null });
  await store.markQuiesced(other.id, T0);
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, deps), { status: "blocked", reason: "moving_on_other_plane" });
  assert.equal(moves.length, 0);
  const merelyEnrolled = arrange();
  await merelyEnrolled.store.open({ id: "mig_live", payerId: "builder_1", livemode: true, createdBy: null });
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, merelyEnrolled.deps)).status, "waiting", "enrolment alone is not a move");
});

test("a suspended builder account goes to an operator, and an earlier starter credit's amount is recorded", async () => {
  const suspended = arrange();
  await migrateOwnerWallet("builder_suspended", APPLY, suspended.deps);
  suspended.advance(QUIET_MS);
  assert.equal((await migrateOwnerWallet("builder_suspended", APPLY, suspended.deps)).status, "needs_operator");
  assert.equal(suspended.moves.length, 0);

  const earlier = arrange({ drawStarter: async () => ({ amountUsdMicros: 5_000_000n }) });
  await migrateOwnerWallet("builder_1", APPLY, earlier.deps);
  earlier.advance(QUIET_MS);
  const done = await migrateOwnerWallet("builder_1", APPLY, earlier.deps);
  assert.equal(done.status, "completed");
  assert.equal((done as { migration: WalletMigration }).migration.starterUsdMicros, 5_000_000n, "what the builder actually holds");
});

test("an agent's wallet moves 1:1, with no starter credit", async () => {
  const { deps, moves, starters, advance } = arrange();
  await migrateOwnerWallet("agent_0xabc", APPLY, deps);
  advance(QUIET_MS);
  assert.equal((await migrateOwnerWallet("agent_0xabc", APPLY, deps)).status, "completed");
  assert.equal(moves.length, 1);
  assert.equal(starters.length, 0);
});

test("an unreadable wallet is retried, never counted as empty; credit still arriving waits", async () => {
  const { deps, store, moves, advance, setWallet } = arrange({ wallet: { kind: "unreadable", detail: "konnect 502" } });
  await migrateOwnerWallet("builder_1", APPLY, deps);
  advance(QUIET_MS);
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, deps), { status: "retry", detail: "konnect 502" });
  assert.equal(store.rows.get("mig_1")!.status, "enrolled");
  setWallet(starterWallet({ pendingUsdMicros: 3_000_000n }));
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, deps), { status: "waiting", reason: "credit_pending", until: null });
  assert.equal(moves.length, 0);
  setWallet(starterWallet());
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, deps)).status, "completed");
});

test("Owner Paid and a negative balance go to an operator before anything moves", async () => {
  for (const wallet of [starterWallet({ plan: "paid" }), starterWallet({ balanceUsdMicros: -4_000_000n, paidUsdMicros: 0n })]) {
    const { deps, moves, starters, advance } = arrange({ wallet });
    await migrateOwnerWallet("builder_1", APPLY, deps);
    advance(QUIET_MS);
    const result = await migrateOwnerWallet("builder_1", APPLY, deps);
    assert.equal(result.status, "needs_operator");
    assert.equal(moves.length + starters.length, 0);
  }
});

test("a failed credit is retried from the frozen figures, never from a new reading", async () => {
  let failures = 1;
  const moved: bigint[] = [];
  const { deps, starters, advance, setWallet } = arrange({
    move: async (input) => {
      if (failures-- > 0) throw new PlatformGrantError("unavailable", "m4 503");
      moved.push(input.amountUsdMicros);
    },
  });
  await migrateOwnerWallet("builder_1", APPLY, deps);
  advance(QUIET_MS);
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, deps), { status: "retry", detail: "m4 503" });
  assert.equal(starters.length, 0, "the starter waits for the paid credit");
  // The trial renews or is otherwise read differently: the frozen starter amount stands.
  setWallet(starterWallet({ trialUsdMicros: 5_000_000n }));
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, deps)).status, "completed");
  assert.deepEqual(starters, [["builder_1", 2_000_000n]]);
  assert.deepEqual(moved, [12_000_000n]);
});

test("a clearinghouse refusal, or promo running short, is reported", async () => {
  const refused = arrange({
    move: async () => {
      throw new PlatformGrantError("refused", "no");
    },
  });
  await migrateOwnerWallet("builder_1", APPLY, refused.deps);
  refused.advance(QUIET_MS);
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, refused.deps)).status, "needs_operator");

  const short = arrange({
    drawStarter: async () => {
      throw new PlatformGrantError("insufficient_promo", "fund it");
    },
  });
  await migrateOwnerWallet("builder_1", APPLY, short.deps);
  short.advance(QUIET_MS);
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, short.deps), { status: "waiting", reason: "promo_short", until: null });
  assert.equal(short.store.rows.get("mig_1")!.status, "snapshotted");
});

test("credit that reached the wallet after the snapshot goes to an operator", async () => {
  const { deps, advance, setWallet } = arrange({
    move: async () => {
      setWallet(starterWallet({ balanceUsdMicros: 22_000_000n, paidUsdMicros: 22_000_000n }));
    },
  });
  await migrateOwnerWallet("builder_1", APPLY, deps);
  advance(QUIET_MS);
  const result = await migrateOwnerWallet("builder_1", APPLY, deps);
  assert.equal(result.status, "needs_operator");
  assert.match((result as { migration: WalletMigration }).migration.lastError ?? "", /wallet_changed/);
});

test("enrolment and the batch need the default app on a plane, and the batch moves unfinished payers", async () => {
  const offPlatform = arrange({ builderApp: async () => null });
  assert.deepEqual(await enrolOwnerWallets(null, offPlatform.deps), { status: "blocked", reason: "not_on_clearinghouse" });
  assert.deepEqual(await migrateUnfinishedOwnerWallets({ limit: 10, after: null, adminId: null }, offPlatform.deps), {
    results: [],
    next: null,
  });

  const { deps, store, advance } = arrange();
  assert.deepEqual(await enrolOwnerWallets("admin_1", deps), { status: "enrolled", count: 0 });
  await store.open({ id: "mig_a", payerId: "builder_a", livemode: false, createdBy: null });
  await store.open({ id: "mig_b", payerId: "builder_b", livemode: false, createdBy: null });
  await store.open({ id: "mig_c", payerId: "builder_c", livemode: false, createdBy: null });
  const page = (after: string | null) => migrateUnfinishedOwnerWallets({ limit: 2, after, adminId: "admin_1" }, deps);
  const first = await page(null);
  assert.deepEqual(
    first.results.map((entry) => [entry.payerId, entry.result.status]),
    [
      ["builder_a", "waiting"],
      ["builder_b", "waiting"],
    ],
  );
  assert.equal(first.next, "builder_b");
  const rest = await page(first.next);
  assert.deepEqual(rest.results.map((entry) => entry.payerId), ["builder_c"]);
  assert.equal(rest.next, null, "the last page");
  advance(QUIET_MS);
  const again = await page(null);
  assert.deepEqual(again.results.map((entry) => entry.result.status), ["completed", "completed"]);
  assert.deepEqual((await page(null)).results.map((entry) => entry.payerId), ["builder_c"], "finished payers leave the list");
});

test("one payer's failure does not stop the batch", async () => {
  const { deps, store, advance } = arrange({
    readWallet: async ({ payerId }) => {
      if (payerId === "builder_a") throw new Error("boom");
      return starterWallet();
    },
  });
  await store.open({ id: "mig_a", payerId: "builder_a", livemode: false, createdBy: null });
  await store.open({ id: "mig_b", payerId: "builder_b", livemode: false, createdBy: null });
  await migrateUnfinishedOwnerWallets({ limit: 10, after: null, adminId: null }, deps);
  advance(QUIET_MS);
  const page = await migrateUnfinishedOwnerWallets({ limit: 10, after: null, adminId: null }, deps);
  assert.deepEqual(
    page.results.map((entry) => [entry.payerId, entry.result.status]),
    [
      ["builder_a", "retry"],
      ["builder_b", "completed"],
    ],
  );
});

test("free credit in the wallet is drawn from promo, and a short promo waits for an operator to fund it", async () => {
  const mixed = starterWallet({ balanceUsdMicros: 15_000_000n, paidUsdMicros: 12_000_000n, freeUsdMicros: 3_000_000n });
  let promoShort = true;
  const { deps, moves, frees, store, advance } = arrange({
    wallet: mixed,
    drawFree: async (input) => {
      if (promoShort) throw new PlatformGrantError("insufficient_promo", "fund it first");
      frees.push(input);
    },
  });
  await migrateOwnerWallet("builder_1", APPLY, deps);
  advance(QUIET_MS);
  assert.deepEqual(await migrateOwnerWallet("builder_1", APPLY, deps), { status: "waiting", reason: "promo_short", until: null });
  assert.equal(store.rows.get("mig_1")!.freeUsdMicros, 3_000_000n, "frozen with the snapshot");
  promoShort = false;
  assert.equal((await migrateOwnerWallet("builder_1", APPLY, deps)).status, "completed");
  assert.deepEqual(moves, [
    { payerId: "builder_1", amountUsdMicros: 12_000_000n, migrationId: "mig_1" },
    { payerId: "builder_1", amountUsdMicros: 12_000_000n, migrationId: "mig_1" },
  ], "paid moves 1:1 under the same refs on each pass");
  assert.deepEqual(frees, [{ payerId: "builder_1", amountUsdMicros: 3_000_000n, migrationId: "mig_1" }]);
});
