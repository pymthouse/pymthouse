/**
 * HTTP shapes for moving owner wallets into builder accounts (`/api/v1/admin/billing/platform/wallets/...`).
 * Amounts are decimal strings of USD micros. A `blocked` result is a 409; every other one is a 200 whose
 * `status` says what to do next (`waiting` and `retry`: call again).
 */
import { NextResponse } from "next/server";

import type { WalletMigration, WalletMigrationResult } from "@/lib/clearinghouse/wallet-migration";
import type { OwnerWalletReading } from "@/lib/openmeter/owner-wallet-reading";

const micros = (value: bigint | null) => (value === null ? null : value.toString());

function migrationJson(migration: WalletMigration) {
  return {
    id: migration.id,
    payerId: migration.payerId,
    livemode: migration.livemode,
    status: migration.status,
    quiescedAt: migration.quiescedAt?.toISOString() ?? null,
    paidUsdMicros: micros(migration.paidUsdMicros),
    freeUsdMicros: micros(migration.freeUsdMicros),
    trialUsdMicros: micros(migration.trialUsdMicros),
    starterUsdMicros: micros(migration.starterUsdMicros),
    lastError: migration.lastError,
  };
}

function walletJson(wallet: OwnerWalletReading) {
  if (wallet.kind !== "read") return wallet;
  return {
    kind: wallet.kind,
    plan: wallet.plan,
    balanceUsdMicros: wallet.balanceUsdMicros.toString(),
    paidUsdMicros: wallet.paidUsdMicros.toString(),
    freeUsdMicros: wallet.freeUsdMicros.toString(),
    pendingUsdMicros: wallet.pendingUsdMicros.toString(),
    trialUsdMicros: wallet.trialUsdMicros.toString(),
  };
}

export function walletMigrationResultJson(result: WalletMigrationResult) {
  switch (result.status) {
    case "blocked":
    case "retry":
    case "no_wallet":
      return result;
    case "preview":
      return {
        status: result.status,
        wallet: walletJson(result.wallet),
        starterUsdMicros: micros(result.starterUsdMicros),
        appsOnOpenMeter: result.appsOnOpenMeter,
      };
    case "waiting":
      return { status: result.status, reason: result.reason, until: result.until?.toISOString() ?? null };
    case "needs_operator":
    case "completed":
      return { status: result.status, migration: migrationJson(result.migration) };
  }
}

export function walletMigrationResponse(result: WalletMigrationResult): NextResponse {
  return NextResponse.json(walletMigrationResultJson(result), { status: result.status === "blocked" ? 409 : 200 });
}
