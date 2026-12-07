import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { enrolOwnerWallets } from "@/lib/clearinghouse/wallet-migration";

/**
 * POST /api/v1/admin/billing/platform/wallets/enrol
 *
 * Run once at the platform default app's flip to the clearinghouse: enrols every PymtHouse user and every
 * member of the default app for wallet migration on its plane. From then on an enrolled builder's starter
 * credit is decided by their wallet's migration (the trial they had left, up to the starter amount), never
 * granted in full on first use. Repeating it enrols only payers who were not.
 */
export const POST = withAdminGuard(async (_request, context) => {
  const result = await enrolOwnerWallets(context.admin.id);
  await writeAuditLog({
    clientId: null,
    actorUserId: context.admin.id,
    action: "admin_owner_wallet_enrol",
    status: result.status === "enrolled" ? "success" : "error",
    correlationId: createCorrelationId(),
    metadata: result,
  });
  return NextResponse.json(result, { status: result.status === "enrolled" ? 200 : 409 });
});
