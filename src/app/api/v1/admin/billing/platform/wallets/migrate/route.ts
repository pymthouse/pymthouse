import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { walletMigrationResultJson } from "@/lib/billing/wallet-migration-http";
import { migrateUnfinishedOwnerWallets } from "@/lib/clearinghouse/wallet-migration";

/** Each payer can take several Konnect and clearinghouse calls; keep a page well inside a function's time. */
const BATCH_LIMIT = 20;

/**
 * POST /api/v1/admin/billing/platform/wallets/migrate
 *
 * Moves a page of up to 20 unfinished owner wallets (enrolled or snapshotted), by payer id, each as far as
 * it can go now: the same steps as `wallets/{payerId}/migrate` with `apply`. Page through with `?after=`
 * set to the answer's `next` until it is null; start again after the quiet period. Each payer's own result
 * says whether it is blocked, waiting, to retry, completed or with an operator.
 */
export const POST = withAdminGuard(async (request, context) => {
  const after = request.nextUrl.searchParams.get("after")?.trim() || null;
  const batch = await migrateUnfinishedOwnerWallets({ limit: BATCH_LIMIT, after, adminId: context.admin.id });
  const results = batch.results.map((entry) => ({ payerId: entry.payerId, ...walletMigrationResultJson(entry.result) }));
  await writeAuditLog({
    clientId: null,
    actorUserId: context.admin.id,
    action: "admin_owner_wallet_migrate_batch",
    status: "success",
    correlationId: createCorrelationId(),
    metadata: { count: results.length, statuses: results.map((r) => r.status) },
  });
  return NextResponse.json({ results, next: batch.next });
});
