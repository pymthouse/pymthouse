/**
 * HTTP shapes for moving apps from OpenMeter to the clearinghouse (`/api/v1/admin/billing/apps/.../migrate`).
 * A `blocked` result is a 409 (a 404 for an unknown app); every other one is a 200 whose `status` says what
 * to do next (`retry`: call again).
 */
import { NextResponse } from "next/server";

import type { AppMigration, AppMigrationResult } from "@/lib/clearinghouse/app-migration";

function migrationJson(migration: AppMigration) {
  return {
    appId: migration.appId,
    status: migration.status,
    flippedAt: migration.flippedAt.toISOString(),
    livemode: migration.livemode,
    subscriptionsCancelledAt: migration.subscriptionsCancelledAt?.toISOString() ?? null,
    lastError: migration.lastError,
  };
}

export function appMigrationResultJson(result: AppMigrationResult) {
  switch (result.status) {
    case "blocked":
      return result;
    case "preview":
      return {
        status: result.status,
        onClearinghouse: result.app.onClearinghouse,
        billingMode: result.app.billingMode,
        livemode: result.app.livemode,
        customers: result.customers,
      };
    case "retry":
      return { status: result.status, detail: result.detail, migration: migrationJson(result.migration) };
    case "completed":
      return { status: result.status, plansEnded: result.plansEnded, migration: migrationJson(result.migration) };
  }
}

function statusOf(result: AppMigrationResult): number {
  if (result.status !== "blocked") return 200;
  return result.reason === "not_found" ? 404 : 409;
}

export function appMigrationResponse(result: AppMigrationResult): NextResponse {
  return NextResponse.json(appMigrationResultJson(result), { status: statusOf(result) });
}
