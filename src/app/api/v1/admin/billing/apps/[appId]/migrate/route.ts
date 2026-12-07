import { NextResponse } from "next/server";

import { withAdminGuardParams } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { appMigrationResponse, appMigrationResultJson } from "@/lib/billing/app-migration-http";
import { migrateApp } from "@/lib/clearinghouse/app-migration";

/**
 * POST /api/v1/admin/billing/apps/{appId}/migrate
 *
 * Body: `{ "apply": true }` to move the app from OpenMeter to the clearinghouse; without it, a dry run that
 * answers what the move would do (`customers`: how many customers' plans it would end), writing nothing.
 * Applied, it flips the app's balance authority to m4 (closing its OpenMeter spending and money-in paths),
 * records when, and ends a merchant app's users' OpenMeter plans: paid plans at the end of their period.
 * `retry` is safe to repeat. An unknown app is a 404; the platform default app is refused (409): it moves
 * by the owner wallet moves.
 */
export const POST = withAdminGuardParams<{ appId: string }>(async (request, { params }, context) => {
  const appId = decodeURIComponent((await params).appId).trim();
  if (!appId) return NextResponse.json({ error: "appId is required" }, { status: 400 });
  const body = (await request.json().catch(() => ({}))) as { apply?: unknown };
  if (body.apply !== undefined && typeof body.apply !== "boolean") {
    return NextResponse.json({ error: "apply must be a boolean" }, { status: 400 });
  }
  const apply = body.apply === true;
  const result = await migrateApp(appId, { apply, adminId: context.admin.id });
  if (apply) {
    await writeAuditLog({
      // Not the app's id: an unknown one would fail the audit row's reference to the app.
      clientId: null,
      actorUserId: context.admin.id,
      action: "admin_app_migrate",
      status: result.status === "blocked" ? "error" : "success",
      correlationId: createCorrelationId(),
      metadata: { appId, result: appMigrationResultJson(result) },
    });
  }
  return appMigrationResponse(result);
});
