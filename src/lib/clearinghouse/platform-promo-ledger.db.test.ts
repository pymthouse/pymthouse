import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { like } from "drizzle-orm";

import { db } from "@/db/index";
import { platformPromoLedger } from "@/db/schema";
import { drizzlePromoLedger, type NewPromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";
import { test } from "@/test-utils/db-guard";

test("promo draws are reserved against what was funded, one at a time, and a refused one is released", async (t) => {
  const run = randomUUID().slice(0, 8);
  t.after(async () => {
    await db.delete(platformPromoLedger).where(like(platformPromoLedger.id, `${run}%`));
  });
  const livemode = false;
  const baseline = (await drizzlePromoLedger.totals(livemode)).availableUsdMicros;
  const entry = (name: string, over: Partial<NewPromoEntry>): NewPromoEntry => ({
    id: `${run}-${name}`,
    livemode,
    kind: "credit",
    payerId: `payer-${run}`,
    amountUsdMicros: 4_000_000n,
    operationRef: `ref-${run}-${name}`,
    note: null,
    createdBy: null,
    ...over,
  });

  const fund = await drizzlePromoLedger.openFund(entry("fund", { kind: "fund", payerId: null, amountUsdMicros: 10_000_000n }));
  assert.equal(fund.status, "pending");
  assert.equal((await drizzlePromoLedger.openFund(entry("fund-again", { kind: "fund", payerId: null, operationRef: fund.operationRef }))).id, fund.id);
  assert.equal((await drizzlePromoLedger.totals(livemode)).availableUsdMicros, baseline, "an unconfirmed fund is not spendable");
  await drizzlePromoLedger.settle(fund.id, "applied", null);

  // Three draws of $4 race for $10: exactly two are reserved.
  const raced = await Promise.all(["a", "b", "c"].map((name) => drizzlePromoLedger.reserveDraw(entry(name, {}))));
  assert.equal(raced.filter((r) => r.kind === "reserved").length, 2);
  const short = raced.find((r) => r.kind === "insufficient");
  assert.equal(short?.kind === "insufficient" ? short.availableUsdMicros - baseline : null, 2_000_000n);

  const [first] = raced.filter((r) => r.kind === "reserved");
  assert.equal(first.kind, "reserved");
  const reserved = first.kind === "reserved" ? first.entry : null;
  assert.ok(reserved);
  const again = await drizzlePromoLedger.reserveDraw(entry("dup", { operationRef: reserved.operationRef }));
  assert.equal(again.kind === "reserved" ? again.entry.id : null, reserved.id, "the same ref answers the same entry");

  await drizzlePromoLedger.settle(reserved.id, "failed", "insufficient unallocated grant balance");
  assert.equal((await drizzlePromoLedger.totals(livemode)).availableUsdMicros - baseline, 6_000_000n);
  const retried = await drizzlePromoLedger.reserveDraw(entry("retry", { operationRef: reserved.operationRef }));
  assert.equal(retried.kind === "reserved" ? retried.entry.id : null, reserved.id, "a failed entry is reserved again");
  assert.equal(retried.kind === "reserved" ? retried.entry.status : null, "pending");
  assert.ok((await drizzlePromoLedger.pending(1000)).some((p) => p.id === reserved.id));
});

test("a builder's starter credit has one entry per plane", async (t) => {
  const run = randomUUID().slice(0, 8);
  t.after(async () => {
    await db.delete(platformPromoLedger).where(like(platformPromoLedger.id, `${run}%`));
  });
  const starter = (name: string) => ({
    id: `${run}-${name}`,
    livemode: true,
    kind: "starter" as const,
    payerId: `builder-${run}`,
    amountUsdMicros: 5_000_000n,
    status: "applied" as const,
    operationRef: `ref-${run}-${name}`,
  });
  await db.insert(platformPromoLedger).values(starter("one"));
  await assert.rejects(db.insert(platformPromoLedger).values(starter("two")), (err: unknown) =>
    String((err as { cause?: unknown }).cause).includes("platform_promo_starter_once"),
  );
  await db.insert(platformPromoLedger).values({ ...starter("sandbox"), livemode: false });
});
