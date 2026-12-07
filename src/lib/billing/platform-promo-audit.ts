/**
 * The audit row for funding the platform grant's promo, written the same way by the admin route and the
 * builders' operator run (`scripts/clearinghouse-move-builders.ts`).
 */
import { createCorrelationId, writeAuditLog } from "@/lib/audit";

export async function auditPlatformGrantFund(
  adminId: string,
  fund: { amountUsdMicros: bigint; note: string },
  outcome: { entryId: string; livemode: boolean } | { error: string },
): Promise<void> {
  await writeAuditLog({
    clientId: null,
    actorUserId: adminId,
    action: "admin_platform_grant_fund",
    status: "error" in outcome ? "error" : "success",
    correlationId: createCorrelationId(),
    metadata: { amountUsdMicros: fund.amountUsdMicros.toString(), note: fund.note, ...outcome },
  });
}
