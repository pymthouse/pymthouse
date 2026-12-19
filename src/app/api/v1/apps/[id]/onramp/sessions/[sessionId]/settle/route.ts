import { NextRequest, NextResponse } from "next/server";
import { resolveAdminUser } from "@/lib/admin-auth";
import { jsonServiceUnavailable } from "@/lib/api-guards";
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
  const resolution = await resolveAdminUser(request);
  if (resolution.status === "unavailable") {
    return jsonServiceUnavailable(resolution.reason).response;
  }
  if (resolution.status !== "admin") {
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
    console.error("[onramp/sessions/settle] failed:", error);
    const message = error instanceof Error ? error.message : "Settlement failed";
    return NextResponse.json({ error: message }, { status: settleFailureStatus(message) });
  }
}

/** Settlement failures by message fragment, checked in order; anything else is 502. */
const SETTLE_FAILURE_STATUS: ReadonlyArray<readonly [status: number, fragments: readonly string[]]> = [
  [404, ["not found"]],
  [409, ["not completed", "transaction pending"]],
  [422, ["cancelled", "failed"]],
  [503, ["Missing required env", "OpenMeter not configured"]],
];

function settleFailureStatus(message: string): number {
  const match = SETTLE_FAILURE_STATUS.find(([, fragments]) =>
    fragments.some((fragment) => message.includes(fragment)),
  );
  return match ? match[0] : 502;
}
