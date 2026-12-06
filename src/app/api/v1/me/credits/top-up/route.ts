import { after, NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { readJsonObjectBody } from "@/lib/billing/owner-wallet-m2m-auth";
import { walletUpstreamErrorResponse } from "@/lib/billing/wallet-http";
import { PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import { grantStarterCredit } from "@/lib/clearinghouse/starter-credit";
import { authOptions } from "@/lib/next-auth-options";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { BuilderTopUpError, createBuilderTopUpCheckout } from "@/lib/stripe/builder-topup-checkout";
import { parseTopUpAmountUsd } from "@/lib/stripe/topup-checkout";

/**
 * POST /api/v1/me/credits/top-up
 *
 * Body: `{ "amountUsd": "25.00" }`. Returns a Stripe Checkout URL for the signed-in builder's own
 * account: their allocation as a user of the platform default app. Once paid, the webhook
 * credits it. 409 while builders' accounts are not on the clearinghouse.
 */
export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  const sessionUser = session?.user as Record<string, unknown> | undefined;
  const userId = typeof sessionUser?.id === "string" ? sessionUser.id : undefined;
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = await readJsonObjectBody(request);
  const amount = parseTopUpAmountUsd(body.amountUsd);
  if (!amount.ok) {
    return NextResponse.json({ error: amount.error }, { status: 400 });
  }
  try {
    const checkout = await createBuilderTopUpCheckout({
      userId,
      amountUsdMicros: amount.amountUsdMicros,
      idempotencyKey: request.headers.get("Idempotency-Key")?.trim() || undefined,
    });
    // A builder's first use of their account earns their starter credit, granted after the response.
    after(() =>
      grantStarterCredit(userId).catch((err: unknown) =>
        console.error("starter credit after top-up failed:", sanitizeForLog(err instanceof Error ? err.message : String(err))),
      ),
    );
    return NextResponse.json(checkout);
  } catch (err) {
    if (err instanceof BuilderTopUpError || err instanceof PaymentRouteError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return walletUpstreamErrorResponse(err, "builder top-up checkout");
  }
}
