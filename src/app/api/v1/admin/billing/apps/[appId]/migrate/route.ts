import { NextResponse } from "next/server";

import { withAdminGuardParams } from "@/lib/api-guards";
import { auditAppMove } from "@/lib/billing/app-migration-audit";
import { appMigrationResponse } from "@/lib/billing/app-migration-http";
import { migrateApp } from "@/lib/clearinghouse/app-migration";

/**
 * POST /api/v1/admin/billing/apps/{appId}/migrate
 *
 * Body: `{ "apply": true }` to move the app from OpenMeter to the clearinghouse; without it, a dry run that
 * answers what the move would do (`customers`: how many customers' plans it would end), writing nothing.
 * Applied, it flips the app's balance authority to m4 (closing its OpenMeter spending and money-in paths),
 * records when, and ends a merchant app's users' OpenMeter plans: paid plans at the end of their period.
 * `retry` is safe to repeat. An unknown app is a 404; the platform default app is refused (409): it moves
 * by the owner wallet moves. Moving a merchant app's users' balances is the operator run's next step
 * (`scripts/clearinghouse-move-apps.ts`), or the balance-move route for one user.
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
  if (apply) await auditAppMove(context.admin.id, appId, result);
  return appMigrationResponse(result);
});
