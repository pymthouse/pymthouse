import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { appMigrationResultJson } from "@/lib/billing/app-migration-http";
import { migrateUnfinishedApps } from "@/lib/clearinghouse/app-migration";

/** Each app can take a Konnect call per merchant user; keep a page well inside a function's time. */
const BATCH_LIMIT = 10;

/**
 * POST /api/v1/admin/billing/apps/migrate
 *
 * Carries on with a page of up to 10 flipped apps whose move has a step left (plans not yet all ended), by
 * app id: the same steps as `apps/{appId}/migrate` with `apply`. Page through with `?after=`
 * set to the answer's `next` until it is null.
 */
export const POST = withAdminGuard(async (request, context) => {
  const after = request.nextUrl.searchParams.get("after")?.trim() || null;
  const batch = await migrateUnfinishedApps({ limit: BATCH_LIMIT, after, adminId: context.admin.id });
  const results = batch.results.map((entry) => ({ appId: entry.appId, ...appMigrationResultJson(entry.result) }));
  await writeAuditLog({
    clientId: null,
    actorUserId: context.admin.id,
    action: "admin_app_migrate_batch",
    status: "success",
    correlationId: createCorrelationId(),
    metadata: { count: results.length, statuses: results.map((r) => r.status) },
  });
  return NextResponse.json({ results, next: batch.next });
});
