import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appUsers, developerApps } from "@/db/schema";
import { clearinghouseBuilderAccountApp, ensureBuilderAccount } from "@/lib/clearinghouse/builder-account";
import { test } from "@/test-utils/db-guard";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";
import { cleanupTestApp, createTestUserWithCleanup, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

test("a builder account is made once on first need, and an operator's suspension stands", async (t) => {
  const seeded = await seedDeveloperAppWithClient();
  t.after(async () => {
    await db.delete(appUsers).where(eq(appUsers.clientId, seeded.clientId));
    await cleanupTestApp(seeded);
  });
  const app = { developerAppId: seeded.clientId, publicClientId: seeded.clientId };
  const builder = await createTestUserWithCleanup(t);
  const rows = () =>
    db
      .select({ id: appUsers.id, status: appUsers.status })
      .from(appUsers)
      .where(and(eq(appUsers.clientId, seeded.clientId), eq(appUsers.externalUserId, builder)));

  assert.equal(await ensureBuilderAccount(app, builder), true);
  const [made] = await rows();
  assert.equal(await ensureBuilderAccount(app, ` ${builder} `), true);
  assert.deepEqual(await rows(), [made], "asking again answers the same account");

  await db.update(appUsers).set({ status: "inactive" }).where(eq(appUsers.id, made.id));
  assert.equal(await ensureBuilderAccount(app, builder), false);
  assert.deepEqual(await rows(), [{ id: made.id, status: "inactive" }]);
});

test("builders' accounts are on the clearinghouse only while the platform default app is m4", async (t) => {
  const seeded = await seedDeveloperAppWithClient();
  t.after(async () => {
    await cleanupTestApp(seeded);
  });
  await withTemporaryPlatformDefault(seeded.clientId, async () => {
    assert.equal(await clearinghouseBuilderAccountApp(), null);
    await db.update(developerApps).set({ balanceAuthority: "m4" }).where(eq(developerApps.id, seeded.clientId));
    assert.equal((await clearinghouseBuilderAccountApp())?.developerAppId, seeded.clientId);
  });
});
