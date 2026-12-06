import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { parseAdminGrantBody } from "@/lib/billing/admin-grant-body";
import { buildGrantIdempotencyKey } from "@/lib/billing/admin-grant-idempotency";
import { platformGrantProblem, promoEntryJson } from "@/lib/billing/platform-promo-http";
import { fundPlatformGrant } from "@/lib/clearinghouse/platform-grant";

/**
 * POST /api/v1/admin/billing/platform/grant/fund
 *
 * Body: `{ "amountUsdMicros": "50000000", "note": "…" }`. Funds the platform grant from the platform's own
 * money, with no payment, for builders' starter and customer-service credit. `Idempotency-Key` makes a
 * repeat the same fund; without one, the same admin, amount and note within a minute is one fund.
 */
export const POST = withAdminGuard(async (request, context) => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = parseAdminGrantBody(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { amountUsdMicros, note } = parsed.value;
  const key =
    request.headers.get("Idempotency-Key")?.trim() ||
    buildGrantIdempotencyKey({
      adminId: context.admin.id,
      ownerUserId: "platform-grant",
      amountUsdMicros: amountUsdMicros.toString(),
      source: "fund",
      note,
    });
  const correlationId = createCorrelationId();
  const audit = (status: "success" | "error", metadata: Record<string, unknown>) =>
    writeAuditLog({
      clientId: null,
      actorUserId: context.admin.id,
      action: "admin_platform_grant_fund",
      status,
      correlationId,
      metadata: { amountUsdMicros: amountUsdMicros.toString(), note, ...metadata },
    });
  try {
    const entry = await fundPlatformGrant({ amountUsdMicros, key, note, adminId: context.admin.id });
    await audit("success", { entryId: entry.id, livemode: entry.livemode });
    return NextResponse.json(promoEntryJson(entry));
  } catch (err) {
    const problem = platformGrantProblem(err);
    await audit("error", { error: err instanceof Error ? err.message : String(err) });
    if (problem) return problem;
    throw err;
  }
});
