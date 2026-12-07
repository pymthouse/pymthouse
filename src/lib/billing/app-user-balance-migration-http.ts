/**
 * HTTP shapes for moving an app user's OpenMeter balance
 * (`/api/v1/admin/billing/apps/{appId}/users/{externalUserId}/balance-move`). Amounts are decimal strings of
 * USD micros. A `blocked` result is a 409 (a 404 for an unknown app); every other one is a 200 whose
 * `status` says what to do next (`waiting` and `retry`: call again).
 */
import { NextResponse } from "next/server";

import type {
  AppUserBalanceMigration,
  AppUserBalanceMigrationResult,
} from "@/lib/clearinghouse/app-user-balance-migration";
import type { AppUserWalletReading } from "@/lib/openmeter/app-user-wallet-reading";

const micros = (value: bigint | null) => (value === null ? null : value.toString());

function migrationJson(migration: AppUserBalanceMigration) {
  return {
    id: migration.id,
    appId: migration.appId,
    externalUserId: migration.externalUserId,
    status: migration.status,
    paidUsdMicros: micros(migration.paidUsdMicros),
    freeUsdMicros: micros(migration.freeUsdMicros),
    lastError: migration.lastError,
  };
}

function walletJson(wallet: AppUserWalletReading) {
  if (wallet.kind !== "read") return wallet;
  return {
    kind: wallet.kind,
    unknownGrantNames: wallet.unknownGrantNames,
    balanceUsdMicros: wallet.balanceUsdMicros.toString(),
    paidUsdMicros: wallet.paidUsdMicros.toString(),
    freeUsdMicros: wallet.freeUsdMicros.toString(),
    pendingUsdMicros: wallet.pendingUsdMicros.toString(),
  };
}

export function appUserBalanceMigrationResultJson(result: AppUserBalanceMigrationResult) {
  switch (result.status) {
    case "blocked":
    case "nothing_to_move":
    case "retry":
      return result;
    case "preview":
      return {
        status: result.status,
        wallet: walletJson(result.wallet),
        migration: result.migration ? migrationJson(result.migration) : null,
      };
    case "waiting":
      return { status: result.status, reason: result.reason, until: result.until?.toISOString() ?? null };
    case "needs_operator":
    case "completed":
      return { status: result.status, migration: migrationJson(result.migration) };
  }
}

function statusOf(result: AppUserBalanceMigrationResult): number {
  if (result.status !== "blocked") return 200;
  return result.reason === "not_found" ? 404 : 409;
}

export function appUserBalanceMigrationResponse(result: AppUserBalanceMigrationResult): NextResponse {
  return NextResponse.json(appUserBalanceMigrationResultJson(result), { status: statusOf(result) });
}
