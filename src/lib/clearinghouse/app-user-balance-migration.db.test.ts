import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { db } from "@/db/index";
import { endUsers } from "@/db/schema";
import { drizzleAppMigrationStore } from "@/lib/clearinghouse/app-migration";
import {
  defaultAppUserBalanceMigrationDeps as deps,
  drizzleAppUserBalanceMigrationStore as store,
} from "@/lib/clearinghouse/app-user-balance-migration";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createAppUser, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

test("a moved app's users are enrolled once each, and their rows freeze figures once and page by id", async (t) => {
  const app = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(app));
  const flippedAt = new Date("2026-12-07T03:00:00Z");
  await drizzleAppMigrationStore.open({ appId: app.clientId, flippedAt, livemode: true, createdBy: null });

  await createAppUser({ clientId: app.clientId, externalUserId: "ext-a" });
  const endUserId = `eu-${randomUUID()}`;
  await db.insert(endUsers).values([
    { id: endUserId, appId: app.clientId, externalUserId: "ext-a" },
    { id: `eu-${randomUUID()}`, appId: app.clientId, externalUserId: "ext-b" },
  ]);
  assert.equal(await store.enrolAll(app.clientId), 2, "app users and end users, once each");
  assert.equal(await store.enrolAll(app.clientId), 0);

  const loaded = await deps.app(app.clientId);
  assert.deepEqual(loaded, {
    appId: app.clientId,
    publicClientId: app.clientId,
    billingMode: null,
    livemode: null,
    flip: { flippedAt, livemode: true },
  });
  assert.equal(await deps.app(`missing_${randomUUID()}`), null);
  assert.deepEqual(await deps.customerKeys(loaded!, "ext-a"), [`eu_${endUserId}`, `${app.clientId}:ext-a`]);

  const a = await store.find(app.clientId, "ext-a");
  assert.equal(a?.status, "enrolled");
  const again = await store.open({ id: randomUUID(), appId: app.clientId, externalUserId: "ext-a" });
  assert.equal(again.id, a?.id, "one row per user of the app");

  const at = new Date("2026-12-07T03:20:00Z");
  const frozen = await store.snapshot(a!.id, { paidUsdMicros: 5_000_000n, freeUsdMicros: 1_000_000n }, at);
  assert.deepEqual([frozen.status, frozen.paidUsdMicros, frozen.freeUsdMicros], ["snapshotted", 5_000_000n, 1_000_000n]);
  const refrozen = await store.snapshot(a!.id, { paidUsdMicros: 9n, freeUsdMicros: 9n }, at);
  assert.equal(refrozen.paidUsdMicros, 5_000_000n, "figures are frozen once");

  await store.noteError(a!.id, "clearinghouse 503");
  assert.equal((await store.find(app.clientId, "ext-a"))?.lastError, "clearinghouse 503");
  const mine = async (after: string | null) =>
    (await store.unfinished(1000, after)).filter((row) => row.appId === app.clientId).map((row) => row.externalUserId);
  assert.deepEqual((await mine(null)).sort(), ["ext-a", "ext-b"]);

  const parkedBefore = await store.countNeedingOperator();
  const b = await store.find(app.clientId, "ext-b");
  await store.finish(b!.id, "needs_operator", "negative_balance", at);
  assert.equal(await store.countNeedingOperator(), parkedBefore + 1);
  const done = await store.finish(a!.id, "completed", null, at);
  assert.deepEqual([done.status, done.lastError], ["completed", null]);
  assert.equal((await store.finish(a!.id, "needs_operator", "late", at)).status, "completed", "a finished row stays finished");
  assert.deepEqual(await mine(null), [], "finished and parked rows are not carried on");
  assert.deepEqual((await store.reopen(a!.id, "late_credit: pi_1", at)).status, "needs_operator", "a late credit reopens");
  assert.equal((await store.reopen(b!.id, "late_credit: pi_2", at)).lastError, "negative_balance", "only a completed row");
});
