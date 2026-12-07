/**
 * Audit rows for applied moves off OpenMeter, written the same way by the admin routes and the operator
 * run (`scripts/clearinghouse-move-apps.ts`). A blocked move is recorded as an error.
 */
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { appMigrationResultJson } from "@/lib/billing/app-migration-http";
import { appUserBalanceMigrationResultJson } from "@/lib/billing/app-user-balance-migration-http";
import type { AppMigrationResult } from "@/lib/clearinghouse/app-migration";
import type { AppUserBalanceMigrationResult } from "@/lib/clearinghouse/app-user-balance-migration";

export async function auditAppMove(adminId: string, appId: string, result: AppMigrationResult): Promise<void> {
  await writeAuditLog({
    // Not the app's id: an unknown one would fail the audit row's reference to the app.
    clientId: null,
    actorUserId: adminId,
    action: "admin_app_migrate",
    status: result.status === "blocked" ? "error" : "success",
    correlationId: createCorrelationId(),
    metadata: { appId, result: appMigrationResultJson(result) },
  });
}

export async function auditAppUserBalanceMove(
  adminId: string,
  appId: string,
  externalUserId: string,
  result: AppUserBalanceMigrationResult,
): Promise<void> {
  await writeAuditLog({
    clientId: null,
    actorUserId: adminId,
    action: "admin_app_user_balance_move",
    status: result.status === "blocked" ? "error" : "success",
    correlationId: createCorrelationId(),
    metadata: { appId, externalUserId, result: appUserBalanceMigrationResultJson(result) },
  });
}
