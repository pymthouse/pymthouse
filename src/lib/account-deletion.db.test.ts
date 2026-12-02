import assert from "node:assert/strict";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { ownerClearinghouseTenants, users } from "@/db/schema";
import {
  canPurgeAccountRow,
  loadAccountDeletionEligibility,
  purgeEmptyAccountUser,
} from "@/lib/account-deletion";
import { test } from "@/test-utils/db-guard";
import { createTestUser, deleteTestUser } from "@/test-utils/fixtures";

test("purgeEmptyAccountUser deletes a row that owns no apps", async (t) => {
  const userId = await createTestUser();
  t.after(async () => {
    await deleteTestUser(userId).catch(() => undefined);
  });

  assert.equal(canPurgeAccountRow(await loadAccountDeletionEligibility(userId)), true);
  await purgeEmptyAccountUser(userId);

  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  assert.equal(rows.length, 0);
});

test("an owner with no apps left but an M4 tenant keeps their account", async (t) => {
  const userId = await createTestUser();
  await db.insert(ownerClearinghouseTenants).values({ ownerId: userId, livemode: false, tenantId: `t_${userId}` });
  t.after(async () => {
    await db.delete(ownerClearinghouseTenants).where(eq(ownerClearinghouseTenants.ownerId, userId));
    await deleteTestUser(userId).catch(() => undefined);
  });
  const eligibility = await loadAccountDeletionEligibility(userId);
  assert.equal(eligibility.ownsApps, false);
  assert.equal(eligibility.holdsClearinghouseTenants, true);
  assert.equal(canPurgeAccountRow(eligibility), false);
});
