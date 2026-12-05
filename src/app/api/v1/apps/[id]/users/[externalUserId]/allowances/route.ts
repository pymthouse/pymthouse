import { NextRequest, NextResponse } from "next/server";
import { authorizeAppForBilling } from "@/lib/billing/app-auth";
import {
  balanceUnavailableResponse,
  clearinghouseCreditBalanceBody,
  openMeterNotConfiguredResponse,
} from "@/lib/balance/payer-balance-responses";
import { readPayerBalance } from "@/lib/balance/read-payer-balance";
import { readAppUserCreditBalance } from "@/lib/openmeter/entitlements";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; externalUserId: string }> },
) {
  const { id: clientId, externalUserId: raw } = await params;
  const externalUserId = decodeURIComponent(raw);
  const access = await authorizeAppForBilling(request, clientId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const currency = request.nextUrl.searchParams.get("filter[currency][eq]")?.trim();
  const featureKey = request.nextUrl.searchParams
    .get("filter[feature_key][eq]")
    ?.trim();

  const result = await readPayerBalance({ appOrClientId: access.app.id, externalUserId }, (payer) =>
    readAppUserCreditBalance({
      ...payer,
      currency: currency || undefined,
      featureKey: featureKey || undefined,
    }),
  );
  if (result.kind === "not_configured") return openMeterNotConfiguredResponse();
  if (result.kind === "unavailable") return balanceUnavailableResponse(result.detail);
  const { balance } = result;
  if (balance.source === "clearinghouse") {
    return NextResponse.json(clearinghouseCreditBalanceBody(externalUserId, balance));
  }
  const credit = balance.view;
  return NextResponse.json({
    externalUserId: credit.externalUserId,
    source: balance.source,
    customerId: credit.customerId,
    currency: credit.currency,
    live: credit.live,
    pending: credit.pending,
    settled: credit.settled,
    retrievedAt: credit.retrievedAt,
  });
}

/**
 * Free prepaid grants are admin-only (customer-service /
 * POST /api/v1/admin/billing/owners/{userId}/grants). Paid top-ups use Stripe
 * Checkout + webhook; onramp settle remains a separate admin path.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; externalUserId: string }> },
) {
  const { id: clientId } = await params;
  const access = await authorizeAppForBilling(request, clientId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json(
    {
      type: "https://pymthouse.com/problems/free-grant-admin-only",
      title: "Free credit grants are admin-only",
      status: 403,
      code: "free_grant_admin_only",
      detail:
        "Manual prepaid credit grants must use POST /api/v1/admin/billing/owners/{userId}/grants (platform admin). For paid balance top-ups use the wallet top-up / Stripe Checkout flow.",
    },
    {
      status: 403,
      headers: { "Content-Type": "application/problem+json" },
    },
  );
}
