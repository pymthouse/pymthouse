import { NextRequest, NextResponse } from "next/server";

import { authenticateAppClient } from "@/lib/auth";
import { requireOpenMeterForUsageReads } from "@/lib/openmeter/constants";
import {
  balanceUnavailableResponse,
  clearinghouseUsageBalanceBody,
  openMeterNotConfiguredResponse,
} from "@/lib/balance/payer-balance-responses";
import { readPayerBalance } from "@/lib/balance/read-payer-balance";
import {
  getUsageBalanceAllowance,
  type UsageBalanceAllowance,
} from "@/lib/openmeter/spendable-allowance";
import { getAuthorizedProviderApp, getProviderApp } from "@/lib/provider-apps";
import { parseUsageQueryParams, validateUsageDateParams } from "@/lib/usage/build-app-usage-response";
import { usageReaderForApp } from "@/lib/usage/readers/usage-reader-for-app";

export type AppUsageApp = {
  id: string;
};

function openMeterNotConfigured(): NextResponse {
  return NextResponse.json({ error: "OpenMeter not configured (OPENMETER_URL required)" }, { status: 503 });
}

/**
 * Usage for Builder / legacy / end-user mounts, read through the app's `UsageReader`: signed-ticket
 * meters (`source: "openmeter"`) or, for an M4 app, job-event meters (`source: "job_events"`).
 */
export async function handleAppUsageGet(
  input: {
    request: Request;
    app: AppUsageApp;
    /** When set, forces filter to this external user (end-user API). */
    forcedExternalUserId?: string | null;
  },
  readerFor: typeof usageReaderForApp = usageReaderForApp,
): Promise<NextResponse> {
  if (!requireOpenMeterForUsageReads()) {
    return openMeterNotConfigured();
  }

  const url = new URL(input.request.url);
  const { startDate, endDate, groupBy, includeRetail } = parseUsageQueryParams(
    url.searchParams,
  );
  const filterUserId =
    input.forcedExternalUserId?.trim() ||
    url.searchParams.get("userId") ||
    null;

  if (groupBy === "daily_pipeline" && !filterUserId?.trim()) {
    return NextResponse.json(
      { error: "userId is required when groupBy=daily_pipeline" },
      { status: 400 },
    );
  }

  const dateError = validateUsageDateParams(startDate, endDate);
  if (dateError) {
    return NextResponse.json({ error: dateError }, { status: 400 });
  }

  const reader = await readerFor(input.app.id);
  const read = await reader.appUsage({
    appId: input.app.id,
    startDate,
    endDate,
    groupBy,
    filterUserId,
    includeRetail,
  });
  if (read.kind === "not_configured") return openMeterNotConfigured();
  if (read.kind === "unsupported_group_by") {
    return NextResponse.json(
      { error: `groupBy=${read.groupBy} is not available for this app's job usage`, code: "unsupported_for_job_usage" },
      { status: 400 },
    );
  }
  return NextResponse.json(read.body);
}

/** A payer's balance from where the app's money is held (`readPayerBalance`). */
export async function handleAppUsageBalanceGet(
  input: { app: AppUsageApp; externalUserId: string },
  read: typeof readPayerBalance<UsageBalanceAllowance> = readPayerBalance,
): Promise<NextResponse> {
  const externalUserId = input.externalUserId.trim();
  if (!externalUserId) {
    return NextResponse.json({ error: "externalUserId is required" }, { status: 400 });
  }

  const result = await read({ appOrClientId: input.app.id, externalUserId }, getUsageBalanceAllowance);
  if (result.kind === "not_configured") return openMeterNotConfiguredResponse();
  if (result.kind === "unavailable") return balanceUnavailableResponse(result.detail);
  const { balance } = result;
  if (balance.source === "clearinghouse") {
    return NextResponse.json(clearinghouseUsageBalanceBody(externalUserId, balance));
  }
  return NextResponse.json({ externalUserId, source: balance.source, ...balance.view });
}

/** Authorize Builder/legacy app usage. Prefer m2mOnly for Builder contract paths. */
export async function resolveAppForUsageAccess(input: {
  request: Request;
  clientId: string;
  /** When true, reject provider-session auth (Builder / Phase-2 usage). */
  m2mOnly?: boolean;
}): Promise<AppUsageApp | null> {
  const clientAuth = await authenticateAppClient(input.request);
  if (clientAuth?.appId === input.clientId) {
    return getProviderApp(input.clientId);
  }
  if (input.m2mOnly) {
    return null;
  }

  try {
    const providerAuth = await getAuthorizedProviderApp(input.clientId);
    return providerAuth?.app ?? null;
  } catch {
    return null;
  }
}

type AppIdRouteContext = { params: Promise<{ id: string }> };

/**
 * Builder + legacy `/apps/.../usage` entrypoint (M2M Basic only).
 * Shared so the two mounts stay identical without CPD clones.
 */
export async function getBuilderAppUsage(
  request: Request,
  context: AppIdRouteContext,
): Promise<NextResponse> {
  const { id: clientId } = await context.params;
  const app = await resolveAppForUsageAccess({
    request,
    clientId,
    m2mOnly: true,
  });
  if (!app) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return handleAppUsageGet({ request, app });
}

/**
 * Builder + legacy `/apps/.../usage/balance` entrypoint (M2M Basic only).
 * Shared so the two mounts stay identical without CPD clones.
 */
export async function getBuilderAppUsageBalance(
  request: NextRequest,
  context: AppIdRouteContext,
): Promise<NextResponse> {
  const { id: clientId } = await context.params;
  const externalUserId = request.nextUrl.searchParams.get("externalUserId")?.trim();
  if (!externalUserId) {
    return NextResponse.json({ error: "externalUserId is required" }, { status: 400 });
  }

  const app = await resolveAppForUsageAccess({
    request,
    clientId,
    m2mOnly: true,
  });
  if (!app) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return handleAppUsageBalanceGet({ app, externalUserId });
}
