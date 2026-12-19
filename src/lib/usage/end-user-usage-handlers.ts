import { NextRequest, NextResponse } from "next/server";

import { bearerCredentialFailure } from "@/lib/api-guards";
import {
  authenticateEndUserOutcome,
  endUserSubjectOverrideError,
  type EndUserAuth,
} from "@/lib/auth/end-user";
import { parseUsageRequestDateRange } from "@/lib/billing-utils";
import { listEndUserSignedTicketSessions } from "@/lib/openmeter/signed-ticket-events";
import { listUsageRequests } from "@/lib/usage/request-log/list-usage-requests";
import {
  handleAppUsageBalanceGet,
  handleAppUsageGet,
} from "@/lib/usage/app-usage-handlers";

/**
 * `publicClientId` is the app the credential must belong to. Omit it for the
 * pathless `/api/v1/user/usage*` routes, where the app is derived from the
 * credential itself.
 */
async function requireEndUserAuth(
  request: NextRequest,
  publicClientId: string | undefined,
  resourceLabel: string,
): Promise<
  | { auth: EndUserAuth }
  | { response: Response }
> {
  const override = endUserSubjectOverrideError(
    request.nextUrl.searchParams,
    resourceLabel,
  );
  if (override) {
    return { response: override };
  }

  const outcome = await authenticateEndUserOutcome(request, {
    expectedPublicClientId: publicClientId,
  });
  if (outcome?.status !== "valid") {
    // 401 with the RFC 6750 challenge for a missing or bad credential, 503
    // when it could not be verified.
    return { response: bearerCredentialFailure(outcome).response };
  }
  return { auth: outcome.auth };
}

/** End-user usage aggregates for path-scoped `/apps/{clientId}/me/usage`. */
export async function handleEndUserMeUsageGet(
  request: NextRequest,
  publicClientId?: string,
): Promise<Response> {
  const gate = await requireEndUserAuth(request, publicClientId, "usage");
  if ("response" in gate) {
    return gate.response;
  }

  return handleAppUsageGet({
    request,
    app: { id: gate.auth.developerAppId },
    forcedExternalUserId: gate.auth.externalUserId,
  });
}

/** End-user plan allowance for `/apps/{clientId}/me/usage/balance`. */
export async function handleEndUserMeUsageBalanceGet(
  request: NextRequest,
  publicClientId?: string,
): Promise<Response> {
  const gate = await requireEndUserAuth(request, publicClientId, "balance");
  if ("response" in gate) {
    return gate.response;
  }

  return handleAppUsageBalanceGet({
    app: { id: gate.auth.developerAppId },
    externalUserId: gate.auth.externalUserId,
  });
}

/** End-user signed-ticket history for `/apps/{clientId}/me/usage/requests`. */
export async function handleEndUserMeUsageRequestsGet(
  request: NextRequest,
  publicClientId?: string,
): Promise<Response> {
  const gate = await requireEndUserAuth(request, publicClientId, "requests");
  if ("response" in gate) {
    return gate.response;
  }
  const { auth } = gate;

  const params = request.nextUrl.searchParams;
  const cursor = params.get("cursor")?.trim() || undefined;
  const manifestId = params.get("manifestId")?.trim() || undefined;
  const gatewayRequestIds = [
    ...new Set(
      params
        .getAll("gatewayRequestId")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  if (gatewayRequestIds.length > 50) {
    return NextResponse.json(
      { error: "at most 50 gatewayRequestId values" },
      { status: 400 },
    );
  }
  if (gatewayRequestIds.some((id) => id.length > 512)) {
    return NextResponse.json(
      { error: "gatewayRequestId too long" },
      { status: 400 },
    );
  }
  const groupBy = params.get("groupBy")?.trim().toLowerCase() || "request";
  const limitRaw = params.get("limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
  const dateRange = parseUsageRequestDateRange(
    params.get("from"),
    params.get("to"),
    { clampOversize: true },
  );
  if (!dateRange.ok) {
    return NextResponse.json({ error: dateRange.error }, { status: 400 });
  }

  if (groupBy !== "request" && groupBy !== "session") {
    return NextResponse.json(
      { error: "Invalid groupBy; use request or session" },
      { status: 400 },
    );
  }

  try {
    if (groupBy === "session") {
      const result = await listEndUserSignedTicketSessions({
        externalUserId: auth.externalUserId,
        clientId: auth.publicClientId,
        cursor,
        limit: Number.isFinite(limit) ? limit : undefined,
        from: dateRange.from,
        to: dateRange.to,
      });

      return NextResponse.json({
        items: result.items,
        nextCursor: result.nextCursor,
        openMeterConfigured: result.openMeterConfigured,
        clientId: auth.publicClientId,
        externalUserId: auth.externalUserId,
        groupBy: "session",
      });
    }

    const result = await listUsageRequests(
      { kind: "end_user", clientId: auth.publicClientId, externalUserId: auth.externalUserId },
      {
        manifestId,
        gatewayRequestIds: gatewayRequestIds.length > 0 ? gatewayRequestIds : undefined,
        cursor,
        limit: Number.isFinite(limit) ? limit : undefined,
        from: dateRange.from,
        to: dateRange.to,
      },
    );

    return NextResponse.json({
      items: result.items,
      nextCursor: result.nextCursor,
      openMeterConfigured: result.openMeterConfigured,
      complete: result.complete,
      clientId: auth.publicClientId,
      externalUserId: auth.externalUserId,
      groupBy: "request",
    });
  } catch (err) {
    console.error("[end-user-usage-requests] OpenMeter list failed:", err);
    return NextResponse.json(
      { error: "Failed to load usage requests" },
      { status: 502 },
    );
  }
}
