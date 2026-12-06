import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { readBuilderAccountJson } from "@/lib/balance/builder-balance";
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
 * `creditAllowance`; none, with no clearinghouse call, for an owner without a tenant), and `builderAccount`:
 * the builder's own account in the platform default app, null while that app is on OpenMeter.
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  const sessionUser = session?.user as Record<string, unknown> | undefined;
  const userId = typeof sessionUser?.id === "string" ? sessionUser.id : undefined;
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [creditAllowance, subscriptions, chargeable, grants, builderAccount] = await Promise.all([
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
    readBuilderAccountJson(userId),
  ]);
  const clearinghouseHeld = sidebarGrantLines(grants);

  const billingPressure = resolveOwnerBillingPressure({
    hasPaymentMethod: chargeable === true,
    creditBalanceUsdMicros: creditAllowance?.balanceUsdMicros ?? null,
    subscriptions,
  });

  return NextResponse.json({ creditAllowance: creditAllowance ?? null, billingPressure, clearinghouseHeld, builderAccount });
}
