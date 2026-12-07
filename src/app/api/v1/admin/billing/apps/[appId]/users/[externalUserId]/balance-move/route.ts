import { NextResponse } from "next/server";

import { withAdminGuardParams } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import {
  appUserBalanceMigrationResponse,
  appUserBalanceMigrationResultJson,
} from "@/lib/billing/app-user-balance-migration-http";
import { migrateAppUserBalance } from "@/lib/clearinghouse/app-user-balance-migration";

/**
 * POST /api/v1/admin/billing/apps/{appId}/users/{externalUserId}/balance-move
 *
 * Body: `{ "apply": true }` to carry the user's balance move on now; without it, a dry run that reads their
 * OpenMeter credit for the app, writing nothing. The system moves every user of a moved app by itself
 * (the scheduled run, and after each request they pay for); this is for looking at one, or not waiting.
 * The dry run also works before the app is flipped; applying is blocked (409) until it is. `waiting` and
 * `retry` are safe to repeat.
 */
export const POST = withAdminGuardParams<{ appId: string; externalUserId: string }>(
  async (request, { params }, context) => {
    const raw = await params;
    const appId = decodeURIComponent(raw.appId).trim();
    const externalUserId = decodeURIComponent(raw.externalUserId).trim();
    if (!appId || !externalUserId) {
      return NextResponse.json({ error: "appId and externalUserId are required" }, { status: 400 });
    }
    const body = (await request.json().catch(() => ({}))) as { apply?: unknown };
    if (body.apply !== undefined && typeof body.apply !== "boolean") {
      return NextResponse.json({ error: "apply must be a boolean" }, { status: 400 });
    }
    const apply = body.apply === true;
    const result = await migrateAppUserBalance(appId, externalUserId, { apply });
    if (apply) {
      await writeAuditLog({
        clientId: null,
        actorUserId: context.admin.id,
        action: "admin_app_user_balance_move",
        status: result.status === "blocked" ? "error" : "success",
        correlationId: createCorrelationId(),
        metadata: { appId, externalUserId, result: appUserBalanceMigrationResultJson(result) },
      });
    }
    return appUserBalanceMigrationResponse(result);
  },
);
