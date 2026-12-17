import assert from "node:assert/strict";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps, providerAdmins } from "@/db/schema";
import { reassignAppOwner } from "@/lib/admin-reassign-app-owner";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { linkAppToAccount } from "@/lib/merchant-profiles/app-link";
import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import { getProfileByAccount } from "@/lib/merchant-profiles/profiles";
import { __testSetHostedOpenMeterClient } from "@/lib/openmeter/client";
import { ensureProviderAdminMembership } from "@/lib/provider-apps";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";

test("reassignAppOwner moves owner_id when the current owner has no credits", async (t) => {
  const nextOwner = await createTestUser();
  const app = await seedDeveloperAppWithClient({
    name: `Reassign ${nextOwner.slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
    await deleteTestUser(nextOwner);
  });
  await ensureProviderAdminMembership(app.userId, app.clientId);
  await db.insert(providerAdmins).values({
    id: crypto.randomUUID(), userId: nextOwner, clientId: app.clientId, role: "admin",
  });

  const result = await reassignAppOwner({
    appId: app.clientId,
    newOwnerUserId: nextOwner,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.ownerId, nextOwner);
  }

  const rows = await db
    .select({ ownerId: developerApps.ownerId })
    .from(developerApps)
    .where(eq(developerApps.id, app.clientId))
    .limit(1);
  assert.equal(rows[0]?.ownerId, nextOwner);

  const memberships = await db
    .select({ userId: providerAdmins.userId, role: providerAdmins.role })
    .from(providerAdmins)
    .where(eq(providerAdmins.clientId, app.clientId));
  assert.deepEqual(memberships, [{ userId: nextOwner, role: "owner" }]);
});

test("a stale balance check cannot move another owner's app, profiles or memberships", async (t) => {
  const app = await seedDeveloperAppWithClient();
  const current = await createTestUser();
  const staleTarget = await createTestUser();
  const env = {
    OPENMETER_TEST_LIVE: "1",
    OPENMETER_ROUTE_MODE: "hosted",
    OPENMETER_API_KEY: "test_balance",
  };
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  t.after(async () => {
    __testSetHostedOpenMeterClient(null);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupTestApp(app);
    await deleteTestUser(current);
    await deleteTestUser(staleTarget);
  });
  await ensureProviderAdminMembership(app.userId, app.clientId);
  const accountId = `acct_${app.clientId}`;
  await linkAppToAccount({
    appId: app.clientId, ownerId: app.userId, accountId,
    livemode: true, onboardingMethod: "account_link",
  });
  Object.assign(process.env, env);
  __testSetHostedOpenMeterClient({
    customers: {
      list: async ({ key }: { key: string }) => ({
        items: [{ key, id: "customer", usageAttribution: { subjectKeys: [key] } }],
      }),
    },
  } as never);
  let checks = 0;
  t.mock.method(globalThis, "fetch", async () => {
    // Another admin finishes a transfer while the first balance read is in flight.
    if (++checks === 1) {
      await reassignAppOwner({ appId: app.clientId, newOwnerUserId: current });
    }
    return new Response(null, { status: 404 });
  });
  const result = await reassignAppOwner({ appId: app.clientId, newOwnerUserId: staleTarget });
  assert.equal(checks, 2);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 409);
  assert.equal(await getAppOwnerId(app.clientId), current);
  assert.equal((await getProfileByAccount(accountId))?.ownerUserId, current);
  const memberships = await db.select({ userId: providerAdmins.userId })
    .from(providerAdmins).where(eq(providerAdmins.clientId, app.clientId));
  assert.deepEqual(memberships, [{ userId: current }]);
});

test("reassignAppOwner refuses an unknown user", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `Missing owner ${Date.now()}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const result = await reassignAppOwner({
    appId: app.clientId,
    newOwnerUserId: "00000000-0000-4000-8000-000000000000",
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 404);
  }
});

test("reassignAppOwner refuses an app whose balance is on M4", async (t) => {
  const nextOwner = await createTestUser();
  const app = await seedDeveloperAppWithClient({ name: `M4 reassign ${nextOwner.slice(0, 8)}` });
  t.after(async () => {
    await cleanupTestApp(app);
    await deleteTestUser(nextOwner);
  });
  await setAppBalanceBinding(app.clientId, { authority: "m4" });

  const result = await reassignAppOwner({ appId: app.clientId, newOwnerUserId: nextOwner });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /M4 clearinghouse/);
  const [row] = await db
    .select({ ownerId: developerApps.ownerId })
    .from(developerApps)
    .where(eq(developerApps.id, app.clientId));
  assert.equal(row?.ownerId, app.userId);
});
