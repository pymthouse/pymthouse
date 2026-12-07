import { NextRequest, NextResponse } from "next/server";

import { readJsonObjectBody } from "@/lib/billing/owner-wallet-m2m-auth";
import { createSandboxGrantTopUp, SandboxGrantTopUpError } from "@/lib/billing/sandbox-grant-top-up";
import { walletUpstreamErrorResponse } from "@/lib/billing/wallet-http";
import { PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import { getAuthorizedProviderApp } from "@/lib/provider-apps";
import { parseTopUpAmountUsd } from "@/lib/stripe/topup-checkout";

/**
 * POST /api/v1/apps/{id}/billing/sandbox-grant/top-up
 *
 * The app's owner (session) funds its sandbox grant, which pays for its sandbox users' test top-ups.
 * Body: `{ "amountUsd": "25.00", "successUrl"?, "cancelUrl"? }`; optional `Idempotency-Key`.
 * Returns a payment-mode Stripe Checkout URL on the platform account. 403 for anyone but the owner,
 * 409 while the app is not on the clearinghouse.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await getAuthorizedProviderApp(id, request);
  if (!access) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const body = await readJsonObjectBody(request);
  const amount = parseTopUpAmountUsd(body.amountUsd);
  if (!amount.ok) return NextResponse.json({ error: amount.error }, { status: 400 });

  try {
    const checkout = await createSandboxGrantTopUp({
      app: { id: access.app.id, ownerId: access.app.ownerId, oidcClientId: access.app.oidcClientId },
      userId: access.userId,
      amountUsdMicros: amount.amountUsdMicros,
      successUrl: typeof body.successUrl === "string" ? body.successUrl : undefined,
      cancelUrl: typeof body.cancelUrl === "string" ? body.cancelUrl : undefined,
      idempotencyKey: request.headers.get("Idempotency-Key")?.trim() || undefined,
    });
    return NextResponse.json({
      checkoutUrl: checkout.checkoutUrl,
      sessionId: checkout.sessionId,
      amountUsdMicros: checkout.amountUsdMicros,
    });
  } catch (err) {
    if (err instanceof SandboxGrantTopUpError || err instanceof PaymentRouteError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return walletUpstreamErrorResponse(err, "sandbox grant top-up checkout");
  }
}
