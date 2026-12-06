/**
 * A customer-service credit to a default-app user once builders' accounts are on the clearinghouse:
 * promo moved from the platform grant into their allocation (platform-grant.ts), audited like the
 * OpenMeter credit it replaces. The admin credit routes call this instead of granting OpenMeter credit.
 */
import { NextResponse } from "next/server";

import { createCorrelationId, writeAuditLog } from "@/lib/audit";
import { platformGrantProblem, promoEntryJson } from "@/lib/billing/platform-promo-http";
import { drawPlatformPromo } from "@/lib/clearinghouse/platform-grant";

export type AdminPromoCreditDeps = {
  draw: typeof drawPlatformPromo;
  audit: typeof writeAuditLog;
};

const defaultDeps: AdminPromoCreditDeps = { draw: drawPlatformPromo, audit: writeAuditLog };

export async function adminPromoCreditResponse(input: {
  adminId: string;
  /** The default app's public client id, for the audit log. */
  clientId: string;
  payerId: string;
  amountUsdMicros: bigint;
  note: string;
  key: string;
  auditMetadata: Record<string, unknown>;
}, deps: AdminPromoCreditDeps = defaultDeps): Promise<NextResponse> {
  const correlationId = createCorrelationId();
  const audit = (status: "success" | "error", metadata: Record<string, unknown>) =>
    deps.audit({
      clientId: input.clientId,
      actorUserId: input.adminId,
      action: "admin_credit_grant",
      status,
      correlationId,
      metadata: {
        ...input.auditMetadata,
        payerId: input.payerId,
        amountUsdMicros: input.amountUsdMicros.toString(),
        note: input.note,
        rail: "platform_promo",
        ...metadata,
      },
    });
  try {
    const entry = await deps.draw({
      kind: "credit",
      payerId: input.payerId,
      amountUsdMicros: input.amountUsdMicros,
      key: input.key,
      note: input.note,
      adminId: input.adminId,
    });
    await audit("success", { entryId: entry.id, livemode: entry.livemode });
    return NextResponse.json({ clientId: input.clientId, rail: "platform_promo", ...promoEntryJson(entry) });
  } catch (err) {
    await audit("error", { error: err instanceof Error ? err.message : String(err) });
    const problem = platformGrantProblem(err);
    if (problem) return problem;
    throw err;
  }
}
