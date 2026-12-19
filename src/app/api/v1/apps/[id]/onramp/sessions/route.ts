import { NextRequest, NextResponse } from "next/server";
import { resolveAdminUser } from "@/lib/admin-auth";
import { jsonServiceUnavailable } from "@/lib/api-guards";
import { getAuthorizedProviderApp } from "@/lib/provider-apps";
import { createOnRampSession } from "@/lib/onramp/sessions";
import { SANDBOX_ONRAMP_USD_AMOUNT } from "@/lib/onramp/amount";
import { m4BalanceAppErrorProblem } from "@/lib/billing/m4-balance-problem";
import { M4BalanceAppError } from "@/lib/clearinghouse/authority";

/**
 * MoonPay / Turnkey prepaid on-ramp — platform-admin only (signer refill tooling).
 * Owner funding uses Stripe payment-method attach on /billing instead.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const resolution = await resolveAdminUser(request);
  if (resolution.status === "unavailable") {
    return jsonServiceUnavailable(resolution.reason).response;
  }
  if (resolution.status !== "admin") {
    return NextResponse.json(
      { error: "Only a platform admin can create MoonPay on-ramp sessions." },
      { status: 403 },
    );
  }
  const admin = resolution.user;

  const { id: clientId } = await params;
  const access = await getAuthorizedProviderApp(clientId, request);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = await request.json().catch(() => ({}));
  const depositWalletAddress = String(body.depositWalletAddress || "").trim();
  const onRampTransactionId = String(body.onRampTransactionId || "").trim();
  const onrampProvider =
    typeof body.onrampProvider === "string" ? body.onrampProvider.trim() : undefined;
  const turnkeyOrganizationId =
    typeof body.turnkeyOrganizationId === "string"
      ? body.turnkeyOrganizationId.trim()
      : undefined;

  // Admin refill credits the signed-in admin's owner wallet for this app context.
  const externalUserId = admin.id;
  const fiatCurrencyCode = "USD";
  const fiatAmount = SANDBOX_ONRAMP_USD_AMOUNT;

  if (!depositWalletAddress || !onRampTransactionId) {
    return NextResponse.json(
      {
        error: "depositWalletAddress and onRampTransactionId are required",
      },
      { status: 400 },
    );
  }

  try {
    const session = await createOnRampSession({
      clientId: access.app.id,
      externalUserId,
      depositWalletAddress,
      onRampTransactionId,
      turnkeyOrganizationId,
      onrampProvider,
      fiatCurrencyCode,
      fiatAmount,
    });

    return NextResponse.json({
      sessionId: session.id,
      status: session.status,
      onRampTransactionId: session.onRampTransactionId,
      externalUserId,
      depositWalletAddress,
      fiatCurrencyCode,
      fiatAmount,
    });
  } catch (error) {
    if (error instanceof M4BalanceAppError) return m4BalanceAppErrorProblem(error);
    const message = error instanceof Error ? error.message : "Failed to create on-ramp session";
    console.error("[onramp/sessions] create failed:", error);
    if (
      message.includes("required") ||
      message.includes("must be a valid EVM address") ||
      message.includes("belongs to another app")
    ) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
