import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appUsers } from "@/db/schema";
import { ensureBuilderAccount } from "@/lib/clearinghouse/builder-account";
import { test } from "@/test-utils/db-guard";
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
