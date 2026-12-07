import assert from "node:assert/strict";
import test from "node:test";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import {
  drawPlatformPromo,
  fundPlatformGrant,
  moveIntoAppAllocation,
  moveIntoBuilderAccount,
  PlatformGrantError,
  readPlatformGrant,
  retryPendingPromo,
  type PlatformGrantDeps,
} from "@/lib/clearinghouse/platform-grant";
import type { NewPromoEntry, PromoEntry, PromoLedger } from "@/lib/clearinghouse/platform-promo-ledger";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const BINDING: AppBalanceBinding = {
  appId: "dev_default",
  ownerId: "admin_1",
  authority: "m4",
  m4Tenants: { live: null, sandbox: ACTOR.tenantId },
};

/** The promo ledger's rules in memory: available = applied funds - pending or applied draws. */
function memoryLedger(): PromoLedger & { rows: PromoEntry[] } {
  const rows: PromoEntry[] = [];
  const open = (entry: NewPromoEntry): PromoEntry => {
    const existing = rows.find((r) => r.operationRef === entry.operationRef);
    if (existing) return { ...existing };
    const row: PromoEntry = { ...entry, status: "pending", lastError: null, createdAt: new Date(rows.length) };
    rows.push(row);
    return { ...row };
  };
  const totals = (livemode: boolean) => {
    const on = rows.filter((r) => r.livemode === livemode);
    const sum = (list: PromoEntry[]) => list.reduce((t, r) => t + r.amountUsdMicros, 0n);
    const fundedUsdMicros = sum(on.filter((r) => r.kind === "fund" && r.status === "applied"));
    const drawnUsdMicros = sum(on.filter((r) => r.kind !== "fund" && r.status !== "failed"));
    return {
      fundedUsdMicros,
      drawnUsdMicros,
      availableUsdMicros: fundedUsdMicros - drawnUsdMicros,
      pendingCount: on.filter((r) => r.status === "pending").length,
    };
  };
  return {
    rows,
    openFund: async (entry) => open(entry),
    reserveDraw: async (entry) => {
      const existing = rows.find((r) => r.operationRef === entry.operationRef);
      if (existing && existing.status !== "failed") return { kind: "reserved", entry: { ...existing } };
      const { availableUsdMicros } = totals(entry.livemode);
      if (availableUsdMicros < entry.amountUsdMicros) return { kind: "insufficient", availableUsdMicros };
      if (existing) {
        Object.assign(existing, { status: "pending", amountUsdMicros: entry.amountUsdMicros, lastError: null });
        return { kind: "reserved", entry: { ...existing } };
      }
      return { kind: "reserved", entry: open(entry) };
    },
    settle: async (id, status, lastError) => {
      const row = rows.find((r) => r.id === id && r.status === "pending");
      if (row) Object.assign(row, { status, lastError });
    },
    totals: async (livemode) => totals(livemode),
    pending: async (limit) => rows.filter((r) => r.status === "pending").slice(0, limit).map((r) => ({ ...r })),
  };
}

function arrange(over: Partial<PlatformGrantDeps> = {}) {
  const m4 = fakeM4(ACTOR, {
    grant: {
      tenantId: ACTOR.tenantId,
      status: "active",
      totalUsdMicros: 100_000_000n,
      unallocatedUsdMicros: 95_000_000n,
      spentUsdMicros: 1_000_000n,
      allocatedUnspentUsdMicros: 4_000_000n,
    },
  });
  const ledger = memoryLedger();
  const routed: string[] = [];
  let ids = 0;
  const deps: PlatformGrantDeps = {
    builderAccountApp: async () => ({ developerAppId: "dev_default", publicClientId: "app_default" }),
    loadBinding: async () => BINDING,
    livemode: async () => false,
    tenant: async () => ({ tenantId: ACTOR.tenantId }),
    route: async (_binding, payerId, livemode) => {
      routed.push(payerId);
      return { appId: "dev_default", payerId, livemode, ...ACTOR };
    },
    m4: m4.port,
    ledger,
    newId: () => `entry_${(ids += 1)}`,
    ...over,
  };
  return { deps, m4, ledger, routed };
}

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => assert.fail("not refused"),
    (e: unknown) => e as PlatformGrantError,
  );

const fund = (deps: PlatformGrantDeps, amountUsdMicros: bigint, key = "k1") =>
  fundPlatformGrant({ amountUsdMicros, key, note: "December promo", adminId: "admin_1" }, deps);
const credit = (deps: PlatformGrantDeps, amountUsdMicros: bigint, key = "c1", payerId = "builder_1") =>
  drawPlatformPromo({ kind: "credit", payerId, amountUsdMicros, key, note: "Goodwill", adminId: "admin_1" }, deps);

test("the admin funds the platform grant on the default app's plane, once per key", async () => {
  const { deps, m4, ledger } = arrange();
  const entry = await fund(deps, 50_000_000n);
  assert.equal(entry.status, "applied");
  assert.match(entry.operationRef, /^promo-grant:v1:sbx:platform:[0-9a-f]{40}$/);
  const again = await fund(deps, 50_000_000n);
  assert.equal(again.id, entry.id);
  assert.deepEqual(m4.calls.map((c) => c.op), ["fundGrant"]);
  assert.equal(ledger.rows.length, 1);
  const reused = await refusal(fund(deps, 60_000_000n));
  assert.deepEqual([reused.code, reused.status], ["key_reused", 409]);
});

test("promo draws never exceed what the admin funded, so a payer's money in the grant is never spent", async () => {
  const { deps, m4 } = arrange();
  const short = await refusal(credit(deps, 5_000_000n));
  assert.deepEqual([short.code, short.status], ["insufficient_promo", 409]);
  assert.equal(m4.calls.length, 0, "refused before the clearinghouse is asked");

  await fund(deps, 7_000_000n);
  const starter = await drawPlatformPromo({ kind: "starter", payerId: "builder_1", amountUsdMicros: 5_000_000n }, deps);
  assert.equal(starter.status, "applied");
  assert.match(starter.operationRef, /^promo-alloc:v1:sbx:starter:/);
  const over = await refusal(credit(deps, 3_000_000n, "c2", "builder_2"));
  assert.equal(over.code, "insufficient_promo");
  const fits = await credit(deps, 2_000_000n, "c3", "builder_2");
  assert.equal(fits.status, "applied");
  assert.deepEqual(m4.calls.map((c) => c.op), ["fundGrant", "fundAllocation", "fundAllocation"]);
});

test("a builder's starter credit is granted once per plane, at the amount first reserved", async () => {
  const { deps, m4 } = arrange();
  await fund(deps, 20_000_000n);
  const first = await drawPlatformPromo({ kind: "starter", payerId: "builder_1", amountUsdMicros: 5_000_000n }, deps);
  const repeat = await drawPlatformPromo({ kind: "starter", payerId: "builder_1", amountUsdMicros: 10_000_000n }, deps);
  assert.equal(repeat.id, first.id);
  assert.equal(repeat.amountUsdMicros, 5_000_000n);
  assert.equal(m4.calls.filter((c) => c.op === "fundAllocation").length, 1);
});

test("a refused draw releases its promo; an unconfirmed one stays pending and is retried under the same ref", async () => {
  const { deps, m4, ledger } = arrange();
  await fund(deps, 10_000_000n);
  m4.next("fundAllocation", { kind: "permanent", status: 409, detail: "insufficient unallocated grant balance" });
  const refused = await refusal(credit(deps, 10_000_000n));
  assert.deepEqual([refused.code, refused.status], ["refused", 422]);
  assert.equal((await ledger.totals(false)).availableUsdMicros, 10_000_000n);

  m4.next("fundAllocation", { kind: "transient", detail: "HTTP 503" });
  const unconfirmed = await refusal(credit(deps, 10_000_000n));
  assert.equal(unconfirmed.code, "unavailable");
  assert.equal((await ledger.totals(false)).availableUsdMicros, 0n, "still reserved while pending");

  assert.deepEqual(await retryPendingPromo(10, deps), { applied: 1, failed: 0, stillPending: 0 });
  const refs = m4.calls.filter((c) => c.op === "fundAllocation").map((c) => c.ref);
  assert.equal(new Set(refs).size, 1, "every attempt sends the same ref");
  assert.equal(ledger.rows.find((r) => r.kind === "credit")?.status, "applied");
});

test("the platform grant is refused until the default app is on the clearinghouse with a plane", async () => {
  const onOpenMeter = arrange({ loadBinding: async () => ({ ...BINDING, authority: "openmeter" }) });
  assert.equal((await refusal(fund(onOpenMeter.deps, 1_000_000n))).code, "not_on_clearinghouse");
  const noPlane = arrange({ livemode: async () => null });
  assert.equal((await refusal(credit(noPlane.deps, 1_000_000n))).code, "no_plane");
  assert.equal(onOpenMeter.m4.calls.length + noPlane.m4.calls.length, 0);
});

test("reading the platform grant shows the clearinghouse's figures beside the promo totals; unreadable is null", async () => {
  const { deps, m4 } = arrange();
  await fund(deps, 9_000_000n);
  const view = await readPlatformGrant(deps);
  assert.equal(view.livemode, false);
  assert.equal(view.grant?.unallocatedUsdMicros, 95_000_000n);
  assert.deepEqual(view.promo, { fundedUsdMicros: 9_000_000n, drawnUsdMicros: 0n, availableUsdMicros: 9_000_000n, pendingCount: 0 });
  m4.next("getGrant", { kind: "transient", detail: "HTTP 503" });
  assert.equal((await readPlatformGrant(deps)).grant, null);
});

test("a payer's own wallet moves into their allocation: the grant, then the allocation, under refs from the migration", async () => {
  const { deps, m4, ledger, routed } = arrange();
  const move = () => moveIntoBuilderAccount({ payerId: "builder_1", amountUsdMicros: 12_000_000n, migrationId: "mig_1" }, deps);
  await move();
  assert.deepEqual(
    m4.calls.map((c) => [c.op, c.ref]),
    [
      ["fundGrant", "migration-grant:v1:sbx:om:mig_1"],
      ["fundAllocation", "migration-alloc:v1:sbx:om:mig_1"],
    ],
  );
  assert.deepEqual(routed, ["builder_1"]);
  assert.equal(ledger.rows.length, 0, "not promo: the platform already holds the payer's money");
  await move();
  assert.equal(m4.applied.length, 2, "a retry repeats the same operations, applied once");
});

test("moving a wallet reports a transient failure for a retry and a refusal for an operator", async () => {
  const transient = arrange();
  transient.m4.next("fundGrant", { kind: "transient", detail: "503" });
  const retry = await refusal(moveIntoBuilderAccount({ payerId: "builder_1", amountUsdMicros: 1n, migrationId: "mig_1" }, transient.deps));
  assert.equal(retry.code, "unavailable");
  assert.equal(transient.routed.length, 0, "the allocation waits for the grant");

  const refused = arrange();
  refused.m4.next("fundAllocation", { kind: "permanent", status: 422, detail: "closed" });
  const no = await refusal(moveIntoBuilderAccount({ payerId: "builder_1", amountUsdMicros: 1n, migrationId: "mig_1" }, refused.deps));
  assert.equal(no.code, "refused");
});

test("a moved wallet's free credit is drawn from promo once per migration row", async () => {
  const { deps, m4, ledger } = arrange();
  await fund(deps, 10_000_000n);
  const draw = () => drawPlatformPromo({ kind: "migration", payerId: "builder_1", amountUsdMicros: 3_000_000n, migrationId: "mig_1" }, deps);
  const entry = await draw();
  assert.equal(entry.status, "applied");
  assert.equal(entry.operationRef, "promo-alloc:v1:sbx:migration:mig_1");
  assert.equal((await draw()).id, entry.id);
  assert.equal(m4.calls.filter((c) => c.op === "fundAllocation").length, 1);
  assert.equal((await ledger.totals(false)).availableUsdMicros, 7_000_000n);
  const changed = await refusal(drawPlatformPromo({ kind: "migration", payerId: "builder_1", amountUsdMicros: 4_000_000n, migrationId: "mig_1" }, deps));
  assert.equal(changed.code, "key_reused");
});

test("an app user's own credit moves into their allocation in the app's tenant, on the plane it was given", async () => {
  const seen: string[] = [];
  const { deps, m4, routed } = arrange({
    loadBinding: async (appId) => {
      seen.push(appId);
      return { ...BINDING, appId };
    },
    livemode: async () => assert.fail("the plane is the caller's"),
  });
  const move = { payerId: "user_1", amountUsdMicros: 4_000_000n, migrationId: "aum_1" };
  await moveIntoAppAllocation({ appId: "dev_merchant", livemode: true }, move, deps);
  assert.deepEqual(seen, ["dev_merchant"]);
  assert.deepEqual(
    m4.calls.map((c) => [c.op, c.ref]),
    [
      ["fundGrant", "migration-grant:v1:live:om:aum_1"],
      ["fundAllocation", "migration-alloc:v1:live:om:aum_1"],
    ],
  );
  assert.deepEqual(routed, ["user_1"]);

  const off = arrange({ loadBinding: async () => ({ ...BINDING, authority: "openmeter" }) });
  const no = await refusal(moveIntoAppAllocation({ appId: "dev_om", livemode: true }, { ...move, migrationId: "aum_2" }, off.deps));
  assert.equal(no.code, "not_on_clearinghouse");
});

test("a payer whose allocation cannot be had is refused for an operator, not retried", async () => {
  for (const [code, expected] of [
    ["already_allotted", "refused"],
    ["actor_revoked", "refused"],
    ["clearinghouse_unavailable", "unavailable"],
  ] as const) {
    const { deps } = arrange({
      route: async () => {
        throw new PaymentRouteError(code, `route ${code}`);
      },
    });
    const err = await refusal(moveIntoBuilderAccount({ payerId: "builder_1", amountUsdMicros: 1n, migrationId: "mig_1" }, deps));
    assert.equal(err.code, expected, code);
  }
});
