import { NextRequest, NextResponse } from "next/server";
import { getAdminUser } from "@/lib/admin-auth";
import { getAuthorizedProviderApp } from "@/lib/provider-apps";
import { M4BalanceAppError } from "@/lib/clearinghouse/authority";
import { settleOnRampSession } from "@/lib/onramp/sessions";

/**
 * MoonPay settle — platform-admin only (signer refill tooling).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; sessionId: string }> },
) {
  const admin = await getAdminUser(request);
  if (!admin) {
    return NextResponse.json(
      { error: "Only a platform admin can settle MoonPay on-ramp sessions." },
      { status: 403 },
    );
  }

  const { id: clientId, sessionId } = await params;
  const access = await getAuthorizedProviderApp(clientId, request);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    const result = await settleOnRampSession({
      clientId: access.app.id,
      sessionId,
    });

    return NextResponse.json({
      sessionId: result.sessionId,
      status: result.status,
      externalUserId: result.externalUserId,
      grantedUsdMicros: result.grantedUsdMicros,
      balanceUsdMicros: result.balanceUsdMicros,
    });
  } catch (error) {
    if (error instanceof M4BalanceAppError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    const message = error instanceof Error ? error.message : "Settlement failed";
    console.error("[onramp/sessions/settle] failed:", error);

    if (message.includes("not found")) {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    if (message.includes("not completed") || message.includes("transaction pending")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }
    if (
      message.includes("cancelled") ||
      message.includes("failed") ||
      message.includes("transaction cancelled") ||
      message.includes("transaction failed")
    ) {
      return NextResponse.json({ error: message }, { status: 422 });
    }
    if (message.includes("Missing required env")) {
      return NextResponse.json({ error: message }, { status: 503 });
    }
    if (message.includes("OpenMeter not configured")) {
      return NextResponse.json({ error: message }, { status: 503 });
    }

    return NextResponse.json({ error: message }, { status: 502 });
  }
}
