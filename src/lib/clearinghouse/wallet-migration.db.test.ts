import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq, like } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps, ownerWalletMigrations } from "@/db/schema";
import { defaultWalletMigrationDeps, drizzleWalletMigrationStore as store } from "@/lib/clearinghouse/wallet-migration";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createAppUser,
  createTestUser,
  createTestUserWithCleanup,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";

test("the migration store opens once per payer and plane, freezes figures once and pages by payer", async (t) => {
  const run = randomUUID().slice(0, 8);
  t.after(async () => {
    await db.delete(ownerWalletMigrations).where(like(ownerWalletMigrations.payerId, `${run}%`));
  });
  const payer = `${run}-a`;
  const opened = await store.open({ id: `${run}-1`, payerId: payer, livemode: false, createdBy: null });
  assert.equal(opened.status, "enrolled");
  const again = await store.open({ id: `${run}-2`, payerId: payer, livemode: false, createdBy: null });
  assert.equal(again.id, opened.id, "one row per payer and plane");
  const live = await store.open({ id: `${run}-3`, payerId: payer, livemode: true, createdBy: null });
  assert.notEqual(live.id, opened.id, "the other plane is its own row");

  const t1 = new Date("2026-12-07T00:00:00Z");
  assert.deepEqual((await store.markQuiesced(opened.id, t1)).quiescedAt, t1);
  assert.deepEqual(
    (await store.markQuiesced(opened.id, new Date("2026-12-08T00:00:00Z"))).quiescedAt,
    t1,
    "the first close stands",
  );

  const figures = { paidUsdMicros: 7_000_000n, freeUsdMicros: 2_000_000n, trialUsdMicros: 1_000_000n, starterUsdMicros: 1_000_000n };
  const frozen = await store.snapshot(opened.id, figures, t1);
  assert.equal(frozen.status, "snapshotted");
  assert.equal(frozen.paidUsdMicros, 7_000_000n);
  assert.equal(frozen.freeUsdMicros, 2_000_000n);
  const refrozen = await store.snapshot(opened.id, { ...figures, paidUsdMicros: 99n }, t1);
  assert.equal(refrozen.paidUsdMicros, 7_000_000n, "figures are frozen once");

  assert.equal((await store.recordStarter(opened.id, 5_000_000n)).starterUsdMicros, 5_000_000n);

  const empty = await store.open({ id: `${run}-5`, payerId: `${run}-c`, livemode: false, createdBy: null });
  await store.release(empty.id);
  assert.equal(await store.find(`${run}-c`, false), null, "a row with nothing to move is removed");
  await store.release(opened.id);
  assert.equal((await store.find(payer, false))?.status, "snapshotted", "never once figures are frozen");

  await store.open({ id: `${run}-4`, payerId: `${run}-b`, livemode: false, createdBy: null });
  const page = (await store.unfinished(false, 500, `${run}-`)).filter((row) => row.payerId.startsWith(run));
  assert.deepEqual(page.map((row) => row.payerId), [`${run}-a`, `${run}-b`]);
  const after = (await store.unfinished(false, 500, `${run}-a`)).filter((row) => row.payerId.startsWith(run));
  assert.deepEqual(after.map((row) => row.payerId), [`${run}-b`]);

  const done = await store.finish(opened.id, "completed", null, t1);
  assert.equal(done.status, "completed");
  const reopened = await store.finish(opened.id, "needs_operator", "late", t1);
  assert.equal(reopened.status, "completed", "a finished row stays finished");
  assert.deepEqual(
    (await store.unfinished(false, 500, `${run}-`)).filter((row) => row.payerId.startsWith(run)).map((row) => row.payerId),
    [`${run}-b`],
  );
});

test("enrolment covers PymtHouse users and the default app's agents, once", async (t) => {
  const app = await seedDeveloperAppWithClient();
  const admin = await createTestUser();
  const builder = await createTestUserWithCleanup(t);
  const agent = `agent-${randomUUID()}`;
  t.after(async () => {
    await db.delete(ownerWalletMigrations).where(eq(ownerWalletMigrations.createdBy, admin));
    await cleanupTestApp(app);
    await deleteTestUser(admin);
  });
  await createAppUser({ clientId: app.clientId, externalUserId: agent });
  const builderApp = { developerAppId: app.clientId, publicClientId: app.clientId };

  const count = await store.enrolAll(builderApp, true, admin);
  assert.ok(count >= 2);
  assert.equal((await store.find(builder, true))?.status, "enrolled");
  assert.equal((await store.find(agent, true))?.status, "enrolled");
  const first = await store.find(builder, true);
  await store.enrolAll(builderApp, true, admin);
  assert.equal((await store.find(builder, true))?.id, first?.id, "repeating enrols no one twice");
});

test("a payer's own apps other than the default app are listed with whether they are still on OpenMeter", async (t) => {
  const owner = await createTestUser();
  const [defaultApp, moved, rollup] = await Promise.all([
    seedDeveloperAppWithClient(),
    seedDeveloperAppWithClient(),
    seedDeveloperAppWithClient(),
  ]);
  // Each seeded app's cleanup deletes its own owner, so the apps are lent to `owner` and handed back.
  t.after(async () => {
    for (const app of [moved, rollup]) {
      await db.update(developerApps).set({ ownerId: app.userId }).where(eq(developerApps.id, app.clientId));
    }
    for (const app of [defaultApp, moved, rollup]) await cleanupTestApp(app);
    await deleteTestUser(owner);
  });
  for (const app of [moved, rollup]) {
    await db.update(developerApps).set({ ownerId: owner }).where(eq(developerApps.id, app.clientId));
  }
  await db.update(developerApps).set({ balanceAuthority: "m4" }).where(eq(developerApps.id, moved.clientId));
  const owned = await defaultWalletMigrationDeps.ownedApps(owner, {
    developerAppId: defaultApp.clientId,
    publicClientId: defaultApp.clientId,
  });
  assert.deepEqual(
    new Map(owned.map((app) => [app.publicClientId, app.onOpenMeter])),
    new Map([
      [moved.clientId, false],
      [rollup.clientId, true],
    ]),
  );
});
