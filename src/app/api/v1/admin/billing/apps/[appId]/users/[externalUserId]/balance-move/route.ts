import { NextResponse } from "next/server";

import { withAdminGuardParams } from "@/lib/api-guards";
import { auditAppUserBalanceMove } from "@/lib/billing/app-migration-audit";
import { appUserBalanceMigrationResponse } from "@/lib/billing/app-user-balance-migration-http";
import { migrateAppUserBalance } from "@/lib/clearinghouse/app-user-balance-migration";

/**
 * POST /api/v1/admin/billing/apps/{appId}/users/{externalUserId}/balance-move
 *
 * Body: `{ "apply": true }` to carry the user's balance move on now; without it, a dry run that reads their
 * OpenMeter credit for the app next to their move's row (if any), writing nothing. The operator run moves
 * every user of the apps it moves (`scripts/clearinghouse-move-apps.ts`); this is for one user. The dry run
 * also works before the app is flipped and after the move, when it shows credit that landed since;
 * applying is blocked (409) until the app is flipped. `waiting` and `retry` are safe to repeat.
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
    if (apply) await auditAppUserBalanceMove(context.admin.id, appId, externalUserId, result);
    return appUserBalanceMigrationResponse(result);
  },
);
