import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, ownerWalletMigrations, platformPromoLedger } from "@/db/schema";
import { defaultStarterCreditDeps } from "@/lib/clearinghouse/starter-credit";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createAppUser, createTestUserWithCleanup, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

test("the starter batch finds active builders of the default app with no starter credit on its plane", async (t) => {
  const app = await seedDeveloperAppWithClient();
  const ids: string[] = [];
  t.after(async () => {
    for (const id of ids) await db.delete(platformPromoLedger).where(eq(platformPromoLedger.id, id));
    for (const id of ids) await db.delete(ownerWalletMigrations).where(eq(ownerWalletMigrations.id, id));
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, app.clientId));
    await cleanupTestApp(app);
  });
  const builderApp = { developerAppId: app.clientId, publicClientId: app.clientId };
  assert.deepEqual(await defaultStarterCreditDeps.ungranted(builderApp, 10), [], "no plane, no batch");
  await db.insert(appBillingConfig).values({ id: randomUUID(), clientId: app.clientId, stripeLivemode: false });

  const [fresh, granted, onOtherPlane, suspended, migrating] = await Promise.all([
    createTestUserWithCleanup(t),
    createTestUserWithCleanup(t),
    createTestUserWithCleanup(t),
    createTestUserWithCleanup(t),
    createTestUserWithCleanup(t),
  ]);
  for (const userId of [fresh, granted, onOtherPlane, migrating]) {
    await createAppUser({ clientId: app.clientId, externalUserId: userId });
  }
  await createAppUser({ clientId: app.clientId, externalUserId: suspended, status: "inactive" });
  // An agent: a member whose id is no PymtHouse user.
  await createAppUser({ clientId: app.clientId, externalUserId: `agent-${randomUUID()}` });
  const starter = (payerId: string, livemode: boolean) => {
    const id = `starter-${randomUUID()}`;
    ids.push(id);
    return { id, livemode, kind: "starter" as const, payerId, amountUsdMicros: 5_000_000n, status: "applied" as const, operationRef: id };
  };
  await db.insert(platformPromoLedger).values([starter(granted, false), starter(onOtherPlane, true)]);
  const migrationId = `migration-${randomUUID()}`;
  ids.push(migrationId);
  await db.insert(ownerWalletMigrations).values({ id: migrationId, payerId: migrating, livemode: false, status: "enrolled" });

  assert.deepEqual(new Set(await defaultStarterCreditDeps.ungranted(builderApp, 10)), new Set([fresh, onOtherPlane]));
  assert.equal(await defaultStarterCreditDeps.settled(builderApp, granted), true);
  assert.equal(await defaultStarterCreditDeps.settled(builderApp, migrating), true, "its wallet's migration decides");
  assert.equal(await defaultStarterCreditDeps.settled(builderApp, onOtherPlane), false, "only on the app's plane");
  assert.equal(await defaultStarterCreditDeps.settled(builderApp, fresh), false);
  assert.equal(await defaultStarterCreditDeps.isBuilder(fresh), true);
  assert.equal(await defaultStarterCreditDeps.isBuilder(`agent-${randomUUID()}`), false);
});
