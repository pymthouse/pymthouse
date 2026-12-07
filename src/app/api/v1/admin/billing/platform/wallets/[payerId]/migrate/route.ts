import { NextResponse } from "next/server";

import { withAdminGuardParams } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { walletMigrationResponse, walletMigrationResultJson } from "@/lib/billing/wallet-migration-http";
import { migrateOwnerWallet } from "@/lib/clearinghouse/wallet-migration";

/**
 * POST /api/v1/admin/billing/platform/wallets/{payerId}/migrate
 *
 * Body: `{ "apply": true }` to move the payer's OpenMeter owner wallet into their builder account; without
 * it, a dry run that reads the wallet and answers what would move, writing nothing. `payerId` is the
 * payer's external user id in the platform default app: a PymtHouse user id, or an agent's id.
 *
 * A dry run also lists the payer's apps still on OpenMeter (`appsOnOpenMeter`); an applied move is blocked
 * (409) until the default app and every app the payer owns are on the clearinghouse. The first
 * applied call starts a quiet period and answers `waiting` with its end; call again then. `retry` and
 * `waiting` are safe to repeat: the figures are frozen once read, and every credit is idempotent.
 */
export const POST = withAdminGuardParams<{ payerId: string }>(async (request, { params }, context) => {
  const payerId = decodeURIComponent((await params).payerId).trim();
  if (!payerId) return NextResponse.json({ error: "payerId is required" }, { status: 400 });
  const body = (await request.json().catch(() => ({}))) as { apply?: unknown };
  if (body.apply !== undefined && typeof body.apply !== "boolean") {
    return NextResponse.json({ error: "apply must be a boolean" }, { status: 400 });
  }
  const apply = body.apply === true;
  const result = await migrateOwnerWallet(payerId, { apply, adminId: context.admin.id });
  if (apply) {
    await writeAuditLog({
      clientId: null,
      actorUserId: context.admin.id,
      action: "admin_owner_wallet_migrate",
      status: result.status === "blocked" ? "error" : "success",
      correlationId: createCorrelationId(),
      metadata: { payerId, result: walletMigrationResultJson(result) },
    });
  }
  return walletMigrationResponse(result);
});
