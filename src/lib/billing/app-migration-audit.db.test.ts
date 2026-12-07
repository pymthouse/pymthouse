import assert from "node:assert/strict";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { authAuditLog } from "@/db/schema";
import { findAdminUser } from "@/lib/admin-auth";
import { auditAppMove, auditAppUserBalanceMove } from "@/lib/billing/app-migration-audit";
import { defaultAppMovesRunDeps } from "@/lib/clearinghouse/app-moves-run";
import { test } from "@/test-utils/db-guard";
import { createTestUser, deleteTestUser } from "@/test-utils/fixtures";

test("an applied move is audited under its admin, and only admins can run the moves", async (t) => {
  const admin = await createTestUser({ role: "admin" });
  const developer = await createTestUser();
  t.after(async () => {
    await db.delete(authAuditLog).where(eq(authAuditLog.actorUserId, admin));
    await deleteTestUser(admin);
    await deleteTestUser(developer);
  });

  assert.equal((await findAdminUser(admin))?.id, admin);
  assert.equal(await findAdminUser(developer), null);
  assert.equal(await defaultAppMovesRunDeps.isAdmin(admin), true);
  assert.equal(await defaultAppMovesRunDeps.isAdmin(developer), false);

  await auditAppMove(admin, "app_gone", { status: "blocked", reason: "not_found" });
  await auditAppUserBalanceMove(admin, "app_1", "user_1", { status: "nothing_to_move", reason: "sandbox" });
  const rows = await db
    .select({ action: authAuditLog.action, status: authAuditLog.status, metadata: authAuditLog.metadata })
    .from(authAuditLog)
    .where(eq(authAuditLog.actorUserId, admin));
  assert.deepEqual(
    rows.map((row) => [row.action, row.status, JSON.parse(row.metadata ?? "{}")]).sort(),
    [
      ["admin_app_migrate", "error", { appId: "app_gone", result: { status: "blocked", reason: "not_found" } }],
      [
        "admin_app_user_balance_move",
        "success",
        { appId: "app_1", externalUserId: "user_1", result: { status: "nothing_to_move", reason: "sandbox" } },
      ],
    ],
  );
});
