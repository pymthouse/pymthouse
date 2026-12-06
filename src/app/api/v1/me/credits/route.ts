import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { sidebarGrantLines } from "@/lib/balance/owner-grant-view";
import { readOwnerGrants } from "@/lib/balance/owner-grants";
import { resolveOwnerBillingPressure } from "@/lib/billing/owner-billing-pressure";
import { authOptions } from "@/lib/next-auth-options";
import { getOwnerPrepaidCreditBalance } from "@/lib/openmeter/credit-allowance-summary";
import { ownerHasChargeablePaymentMethod } from "@/lib/openmeter/owner-payment-method";
import { listOwnerActiveSubscriptions } from "@/lib/owner-billing-data";

/**
 * Lightweight owner prepaid credit summary for the dashboard sidebar.
 * Single Konnect customer lookup (`owner:{users.id}`) — not an end-user sum.
 * Also returns billingPressure so the sidebar can nudge cardless exhausted owners, and
 * `clearinghouseHeld`: what the clearinghouse holds for the owner's M4 apps, summed per plane (never part of
 * `creditAllowance`; none, with no clearinghouse call, for an owner without a tenant).
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  const sessionUser = session?.user as Record<string, unknown> | undefined;
  const userId = typeof sessionUser?.id === "string" ? sessionUser.id : undefined;
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [creditAllowance, subscriptions, chargeable, grants] = await Promise.all([
    getOwnerPrepaidCreditBalance(userId),
    listOwnerActiveSubscriptions(userId).catch((err) => {
      console.warn(
        "me/credits: subscription lookup failed",
        err instanceof Error ? err.message : String(err),
      );
      return [];
    }),
    ownerHasChargeablePaymentMethod(userId).catch((err) => {
      console.warn(
        "me/credits: chargeability lookup failed",
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }),
    readOwnerGrants(userId).catch((err) => {
      console.warn(
        "me/credits: clearinghouse grant lookup failed",
        err instanceof Error ? err.message : String(err),
      );
      return [];
    }),
  ]);
  const clearinghouseHeld = sidebarGrantLines(grants);

  const billingPressure = resolveOwnerBillingPressure({
    hasPaymentMethod: chargeable === true,
    creditBalanceUsdMicros: creditAllowance?.balanceUsdMicros ?? null,
    subscriptions,
  });

  return NextResponse.json({ creditAllowance: creditAllowance ?? null, billingPressure, clearinghouseHeld });
}
