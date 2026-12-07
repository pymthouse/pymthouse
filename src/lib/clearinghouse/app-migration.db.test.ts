import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, appMigrations, billingCustomers, developerApps, endUsers } from "@/db/schema";
import {
  appUserCustomers,
  defaultAppMigrationDeps,
  drizzleAppMigrationStore as store,
} from "@/lib/clearinghouse/app-migration";
import { findStarterPlanIdentity } from "@/lib/openmeter/end-app-user-plans";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createAppUser, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

test("the app move store records the flip once, keeps its start, and pages unfinished apps", async (t) => {
  const first = await seedDeveloperAppWithClient();
  const second = await seedDeveloperAppWithClient();
  t.after(async () => {
    await cleanupTestApp(first);
    await cleanupTestApp(second);
  });
  const t0 = new Date("2026-12-07T03:00:00Z");
  const opened = await store.open({ appId: first.clientId, flippedAt: t0, livemode: true, createdBy: null });
  assert.deepEqual([opened.status, opened.flippedAt, opened.livemode], ["flipped", t0, true]);
  const again = await store.open({ appId: first.clientId, flippedAt: new Date(), livemode: false, createdBy: null });
  assert.deepEqual([again.flippedAt, again.livemode], [t0, true], "the first flip stands");

  await store.noteError(first.clientId, "konnect 502");
  assert.equal((await store.find(first.clientId))?.lastError, "konnect 502");
  const t1 = new Date("2026-12-07T04:00:00Z");
  const cancelled = await store.subscriptionsCancelled(first.clientId, t1);
  assert.deepEqual([cancelled.subscriptionsCancelledAt, cancelled.lastError], [t1, null]);

  await store.open({ appId: second.clientId, flippedAt: t0, livemode: null, createdBy: null });
  const mine = (rows: { appId: string }[]) =>
    rows.map((row) => row.appId).filter((id) => id === first.clientId || id === second.clientId);
  assert.deepEqual(mine(await store.unfinished(1000, null)), [first.clientId, second.clientId].sort());

  assert.equal((await store.complete(first.clientId, t1)).status, "completed");
  assert.deepEqual(mine(await store.unfinished(1000, null)), [second.clientId]);
  await store.noteError(first.clientId, "late");
  assert.equal((await store.complete(first.clientId, t1)).status, "completed", "a completed move stays completed");
});

test("the move loads an app with its billing mode and plane, and finds its users' customers by every key", async (t) => {
  const app = await seedDeveloperAppWithClient();
  const endUserId = `eu-${randomUUID()}`;
  t.after(async () => {
    await db.delete(billingCustomers).where(eq(billingCustomers.clientId, app.clientId));
    await db.delete(appMigrations).where(eq(appMigrations.appId, app.clientId));
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, app.clientId));
    await cleanupTestApp(app);
  });

  const plain = await defaultAppMigrationDeps.loadApp(app.clientId);
  assert.deepEqual(
    plain && [plain.publicClientId, plain.onClearinghouse, plain.isPlatformDefault, plain.billingMode, plain.livemode],
    [app.clientId, false, false, null, null],
  );
  await db.insert(appBillingConfig).values({ id: randomUUID(), clientId: app.clientId, billingMode: "merchant", stripeLivemode: true });
  await db.update(developerApps).set({ balanceAuthority: "m4" }).where(eq(developerApps.id, app.clientId));
  const merchant = await defaultAppMigrationDeps.loadApp(app.clientId);
  assert.deepEqual(merchant && [merchant.onClearinghouse, merchant.billingMode, merchant.livemode], [true, "merchant", true]);
  assert.equal(await defaultAppMigrationDeps.loadApp("app_missing"), null);

  await createAppUser({ clientId: app.clientId, externalUserId: "ext-1" });
  await db.insert(endUsers).values({ id: endUserId, appId: app.clientId, externalUserId: "ext-1" });
  await db.insert(billingCustomers).values([
    { id: randomUUID(), customerKey: "eu_registered", kind: "end_user", clientId: app.clientId, openmeterCustomerId: "cus_registered" },
    { id: randomUUID(), customerKey: "owner_key", kind: "platform_user", clientId: app.clientId, openmeterCustomerId: "cus_owner" },
  ]);
  const looked: string[] = [];
  const known: Record<string, string> = { [`eu_${endUserId}`]: "cus_live", [`sbx_eu_${endUserId}`]: "cus_registered" };
  const customers = await appUserCustomers({ appId: app.clientId, publicClientId: app.clientId }, async (key) => {
    looked.push(key);
    return known[key] ?? null;
  });
  assert.deepEqual(customers.sort(), ["cus_live", "cus_registered"], "deduplicated; the owner's customer is not a user's");
  assert.equal(looked.length, 3, "live, sandbox and legacy keys");

  const starter = await findStarterPlanIdentity(app.clientId);
  assert.ok(starter?.planKey, "the app's Starter plan is found without making one");
  assert.equal(await findStarterPlanIdentity(`missing_${randomUUID()}`), null);
});
