/**
 * Audit rows for applied moves off OpenMeter, written the same way by the admin routes and the operator
 * runs (`scripts/clearinghouse-move-apps.ts`, `scripts/clearinghouse-move-builders.ts`). A blocked move is
 * recorded as an error.
 */
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { appMigrationResultJson } from "@/lib/billing/app-migration-http";
import { appUserBalanceMigrationResultJson } from "@/lib/billing/app-user-balance-migration-http";
import { walletMigrationResultJson } from "@/lib/billing/wallet-migration-http";
import type { AppMigrationResult } from "@/lib/clearinghouse/app-migration";
import type { AppUserBalanceMigrationResult } from "@/lib/clearinghouse/app-user-balance-migration";
import type { WalletMigrationResult } from "@/lib/clearinghouse/wallet-migration";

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

export async function auditOwnerWalletMove(adminId: string, payerId: string, result: WalletMigrationResult): Promise<void> {
  await writeAuditLog({
    clientId: null,
    actorUserId: adminId,
    action: "admin_owner_wallet_migrate",
    status: result.status === "blocked" ? "error" : "success",
    correlationId: createCorrelationId(),
    metadata: { payerId, result: walletMigrationResultJson(result) },
  });
}

export async function auditOwnerWalletEnrol(
  adminId: string,
  result: { status: "enrolled"; count: number } | { status: "blocked"; reason: string },
): Promise<void> {
  await writeAuditLog({
    clientId: null,
    actorUserId: adminId,
    action: "admin_owner_wallet_enrol",
    status: result.status === "enrolled" ? "success" : "error",
    correlationId: createCorrelationId(),
    metadata: result,
  });
}

/** A step of the default app's move by the builders' operator run: its plane switch, or its flip. */
export async function auditDefaultAppMove(
  adminId: string,
  appId: string,
  step: { kind: "plane" | "flip"; livemode: boolean },
): Promise<void> {
  await writeAuditLog({
    clientId: null,
    actorUserId: adminId,
    action: "admin_default_app_migrate",
    status: "success",
    correlationId: createCorrelationId(),
    metadata: { appId, ...step },
  });
}
