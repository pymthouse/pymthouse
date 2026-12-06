/**
 * How a clearinghouse balance answers each balance route, beside the route's OpenMeter body, and the one
 * answer for a balance that cannot be read now. Every body says its `source`.
 */
import { NextResponse } from "next/server";

import type { ClearinghouseBalance } from "@/lib/balance/payer-balance";
import { microsToUsdDecimal } from "@/lib/clearinghouse/money";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

function hasAccess(balance: ClearinghouseBalance): boolean {
  return balance.status === "active" && balance.availableUsdMicros > 0n;
}

/**
 * `GET …/usage/balance` for an `m4` app. The allocation has no plan cycle: what is available is the
 * balance, the remaining and the spendable amount alike; granted and spent are the allocation's own.
 */
export function clearinghouseUsageBalanceBody(externalUserId: string, balance: ClearinghouseBalance) {
  const available = balance.availableUsdMicros.toString();
  return {
    externalUserId,
    source: "clearinghouse" as const,
    asOf: balance.asOf.toISOString(),
    balanceUsdMicros: available,
    remainingUsdMicros: available,
    spendableUsdMicros: available,
    lifetimeGrantedUsdMicros: balance.grantedUsdMicros?.toString() ?? null,
    consumedUsdMicros: balance.spentUsdMicros?.toString() ?? null,
    allocationStatus: balance.status,
    hasAccess: hasAccess(balance),
  };
}

/**
 * `GET …/users/{externalUserId}/allowances` for an `m4` app. The Konnect credit ledger's `live` and
 * `settled` are both what is available (an allocation has nothing pending); `customerId`, an OpenMeter
 * customer, does not apply.
 */
export function clearinghouseCreditBalanceBody(externalUserId: string, balance: ClearinghouseBalance) {
  const available = microsToUsdDecimal(balance.availableUsdMicros);
  return {
    externalUserId,
    source: "clearinghouse" as const,
    customerId: null,
    currency: "USD",
    live: available,
    pending: null,
    settled: available,
    retrievedAt: balance.asOf.toISOString(),
    availableUsdMicros: balance.availableUsdMicros.toString(),
    grantedUsdMicros: balance.grantedUsdMicros?.toString() ?? null,
    spentUsdMicros: balance.spentUsdMicros?.toString() ?? null,
    allocationStatus: balance.status,
  };
}

/** The clearinghouse's own words stay in the log: they can name private hosts. */
export function balanceUnavailableResponse(detail: string): NextResponse {
  console.warn(`[balance] payer balance unavailable: ${sanitizeForLog(detail)}`);
  return NextResponse.json(
    { error: "The balance cannot be read right now", code: "balance_unavailable" },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

export function openMeterNotConfiguredResponse(): NextResponse {
  return NextResponse.json({ error: "OpenMeter not configured" }, { status: 503 });
}
