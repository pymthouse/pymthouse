/**
 * HTTP shapes for the platform grant's admin routes (`/api/v1/admin/billing/platform/...`) and the admin
 * credits that draw on it. Amounts are decimal strings of USD micros.
 */
import { NextResponse } from "next/server";

import { PlatformGrantError, type PlatformGrantView } from "@/lib/clearinghouse/platform-grant";
import type { PromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";

export function promoEntryJson(entry: PromoEntry) {
  return {
    id: entry.id,
    livemode: entry.livemode,
    kind: entry.kind,
    payerId: entry.payerId,
    amountUsdMicros: entry.amountUsdMicros.toString(),
    status: entry.status,
    note: entry.note,
    createdAt: entry.createdAt.toISOString(),
  };
}

export function platformGrantJson(view: PlatformGrantView) {
  return {
    livemode: view.livemode,
    tenantId: view.tenantId,
    grant: view.grant
      ? {
          status: view.grant.status,
          totalUsdMicros: view.grant.totalUsdMicros.toString(),
          unallocatedUsdMicros: view.grant.unallocatedUsdMicros.toString(),
          allocatedUnspentUsdMicros: view.grant.allocatedUnspentUsdMicros.toString(),
          spentUsdMicros: view.grant.spentUsdMicros.toString(),
        }
      : null,
    promo: {
      fundedUsdMicros: view.promo.fundedUsdMicros.toString(),
      drawnUsdMicros: view.promo.drawnUsdMicros.toString(),
      availableUsdMicros: view.promo.availableUsdMicros.toString(),
      pendingCount: view.promo.pendingCount,
    },
  };
}

/** A refusal as a problem response; null for any other error, which the route handles as its own. */
export function platformGrantProblem(err: unknown): NextResponse | null {
  if (!(err instanceof PlatformGrantError)) return null;
  return NextResponse.json(
    {
      type: `https://pymthouse.com/problems/platform-grant-${err.code.replaceAll("_", "-")}`,
      title: "Platform grant",
      status: err.status,
      code: err.code,
      error: err.message,
    },
    { status: err.status, headers: { "Content-Type": "application/problem+json" } },
  );
}
