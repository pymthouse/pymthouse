import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db } from "@/db/index";
import { appClearinghouseTenants, developerApps } from "@/db/schema";
import { defaultOwnerGrantDeps } from "@/lib/balance/owner-grants";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";

test("what is held for an owner's app users leaves out the platform default app: builders' own accounts", async (t) => {
  const developerApp = await seedDeveloperAppWithClient();
  const defaultApp = await seedDeveloperAppWithClient();
  const apps = [developerApp.clientId, defaultApp.clientId];
  t.after(async () => {
    await db.delete(appClearinghouseTenants).where(inArray(appClearinghouseTenants.appId, apps));
    await db.update(developerApps).set({ ownerId: defaultApp.userId }).where(eq(developerApps.id, defaultApp.clientId));
    await cleanupTestApp(defaultApp);
    await cleanupTestApp(developerApp);
  });
  // One owner (the administrator) operates both apps.
  await db.update(developerApps).set({ ownerId: developerApp.userId }).where(eq(developerApps.id, defaultApp.clientId));
  await db.insert(appClearinghouseTenants).values(
    apps.map((appId) => ({ appId, livemode: false, tenantId: `t_${randomUUID()}` })),
  );

  await withTemporaryPlatformDefault(defaultApp.clientId, async () => {
    const tenants = await defaultOwnerGrantDeps.tenants(developerApp.userId);
    assert.deepEqual(
      tenants.map((tenant) => tenant.app.id),
      [developerApp.clientId],
    );
  });
});
