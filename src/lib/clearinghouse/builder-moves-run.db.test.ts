import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq, like } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, authAuditLog, developerApps, ownerWalletMigrations } from "@/db/schema";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { defaultBuilderMovesRunDeps as deps } from "@/lib/clearinghouse/builder-moves-run";
import { drizzleWalletMigrationStore } from "@/lib/clearinghouse/wallet-migration";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createTestUser, deleteTestUser, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";

async function auditRows(adminId: string) {
  const rows = await db
    .select({ action: authAuditLog.action, status: authAuditLog.status, metadata: authAuditLog.metadata })
    .from(authAuditLog)
    .where(eq(authAuditLog.actorUserId, adminId));
  return rows.map((row) => [row.action, row.status, JSON.parse(row.metadata ?? "{}")] as const);
}

test("the run's defaults move the default app's plane and authority, audited under the admin", async (t) => {
  const admin = await createTestUser({ role: "admin" });
  const defaultApp = await seedDeveloperAppWithClient({ ownerId: admin });
  t.after(async () => {
    await db.delete(authAuditLog).where(eq(authAuditLog.actorUserId, admin));
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, defaultApp.clientId));
    await cleanupTestApp(defaultApp);
    await deleteTestUser(admin);
  });

  await withTemporaryPlatformDefault(defaultApp.clientId, async () => {
    assert.deepEqual(await deps.defaultApp(), { appId: defaultApp.clientId, onClearinghouse: false, livemode: null });

    // On OpenMeter the platform grant cannot be funded: the refusal is reported and audited, not thrown.
    const promo = await deps.fundPromo({ amountUsdMicros: 1_000_000n, key: "k", adminId: admin });
    assert.equal(promo.status, "failed");

    await deps.setPlane(defaultApp.clientId, true, admin);
    await deps.flip(defaultApp.clientId, true, admin);
    assert.deepEqual(await deps.defaultApp(), { appId: defaultApp.clientId, onClearinghouse: true, livemode: true });
  });

  const rows = await auditRows(admin);
  const moves = rows.filter(([action]) => action === "admin_default_app_migrate");
  assert.deepEqual(
    moves.map(([, status, metadata]) => `${status} ${metadata.appId} ${metadata.kind} ${metadata.livemode}`).sort(),
    [`success ${defaultApp.clientId} flip true`, `success ${defaultApp.clientId} plane true`],
  );
  const fund = rows.find(([action]) => action === "admin_platform_grant_fund");
  assert.equal(fund?.[1], "error");
  assert.equal(fund?.[2].amountUsdMicros, "1000000");
});

test("the run's defaults list a builder's apps on OpenMeter, the unfinished payers, and audit an applied wallet move", async (t) => {
  const run = randomUUID().slice(0, 8);
  const admin = await createTestUser({ role: "admin" });
  const builder = await createTestUser();
  const onOpenMeter = await seedDeveloperAppWithClient({ ownerId: builder });
  const onClearinghouse = await seedDeveloperAppWithClient({ ownerId: builder });
  await setAppBalanceBinding(onClearinghouse.clientId, { authority: "m4" });
  t.after(async () => {
    await db.delete(ownerWalletMigrations).where(like(ownerWalletMigrations.payerId, `${run}%`));
    await db.delete(authAuditLog).where(eq(authAuditLog.actorUserId, admin));
    // Each cleanup deletes its app's owner: hand the second app to the admin first.
    await db.update(developerApps).set({ ownerId: admin }).where(eq(developerApps.id, onClearinghouse.clientId));
    await cleanupTestApp(onOpenMeter);
    await cleanupTestApp({ ...onClearinghouse, userId: admin });
  });

  assert.deepEqual(await deps.appsOnOpenMeter(builder), [onOpenMeter.clientId]);
  const [app] = await db.select({ owner: developerApps.ownerId }).from(developerApps).where(eq(developerApps.id, onOpenMeter.clientId));
  assert.equal(app?.owner, builder);

  await drizzleWalletMigrationStore.open({ id: `${run}-1`, payerId: `${run}-a`, livemode: true, createdBy: null });
  await drizzleWalletMigrationStore.open({ id: `${run}-2`, payerId: `${run}-b`, livemode: true, createdBy: null });
  const figures = { paidUsdMicros: 0n, freeUsdMicros: 0n, trialUsdMicros: 0n, starterUsdMicros: 0n };
  await drizzleWalletMigrationStore.snapshot(`${run}-2`, figures, new Date());
  await drizzleWalletMigrationStore.finish(`${run}-2`, "completed", null, new Date());
  const unfinished = (await deps.unfinishedPayers(true)).filter((payerId) => payerId.startsWith(run));
  assert.deepEqual(unfinished, [`${run}-a`]);

  // The default app is not on the clearinghouse here, so the move is blocked: a dry run writes nothing,
  // and an applied one is audited as an error.
  assert.equal((await deps.moveWallet(`${run}-a`, false, admin)).status, "blocked");
  assert.equal((await deps.moveWallet(`${run}-a`, true, admin)).status, "blocked");
  const rows = await auditRows(admin);
  assert.deepEqual(
    rows.map(([action, status, metadata]) => [action, status, metadata.payerId]),
    [["admin_owner_wallet_migrate", "error", `${run}-a`]],
  );
});
