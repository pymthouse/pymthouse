import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import {
  normalizeOwnerStarterPlanName,
  resolveBuilderStarterCredit,
  resolvePlatformOwnerStarterDefault,
  setBuilderStarterCredit,
} from "@/lib/billing/platform-owner-starter-default";
import { republishPlatformOwnerAllowancePlans } from "@/lib/billing/republish-platform-owner-allowance-plans";
import { readOptionalStringField } from "@/lib/billing/owner-tier-body";
import {
  OWNER_PAID_PLAN_KEY,
  peekOwnerPaidPlanPublished,
} from "@/lib/openmeter/owner-paid-plan";
import { OWNER_STARTER_PLAN_KEY } from "@/lib/openmeter/owner-starter-key";

/** A non-negative integer string of USD micros, or null when the value is not one. */
function readMicros(raw: unknown): string | null {
  let micros: string | null = null;
  if (typeof raw === "string") {
    micros = raw.trim();
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    micros = String(Math.trunc(raw));
  }
  return micros && /^\d+$/.test(micros) ? micros : null;
}

/**
 * GET /api/v1/admin/billing/platform
 * Resolved Owner Starter platform default + Owner Paid published snapshot, and builders' starter credit
 * (granted once into each builder's M4 account; a builder's owner override comes first).
 */
export const GET = withAdminGuard(async () => {
  const [resolved, paid, builderStarter] = await Promise.all([
    resolvePlatformOwnerStarterDefault(),
    peekOwnerPaidPlanPublished(),
    resolveBuilderStarterCredit(),
  ]);
  return NextResponse.json({
    builderStarterCreditUsdMicros: builderStarter.builderStarterCreditUsdMicros.toString(),
    builderStarterCreditSource: builderStarter.source,
    ownerStarterIncludedUsdMicros: resolved.ownerStarterIncludedUsdMicros,
    ownerStarterPlanName: resolved.ownerStarterPlanName,
    source: resolved.source,
    updatedBy: resolved.updatedBy,
    updatedAt: resolved.updatedAt,
    planKey: OWNER_STARTER_PLAN_KEY,
    ownerPaidPlanKey: paid.planKey || OWNER_PAID_PLAN_KEY,
    ownerPaidOpenmeterPlanId: paid.openmeterPlanId,
    ownerPaidIncludedUsdMicros: paid.publishedIncludedUsdMicros,
  });
});

/**
 * PATCH /api/v1/admin/billing/platform
 * Either or both of:
 * - `ownerStarterIncludedUsdMicros`: persist a new Developer wallet default and republish Owner Starter +
 *   Owner Paid. Pass `resync: true` to also migrate subscribers still on the shared Starter base key.
 * - `builderStarterCreditUsdMicros`: builders' starter credit in their M4 accounts ("0" turns it off).
 *   Applies to builders granted after this; nothing is republished.
 */
export const PATCH = withAdminGuard(async (request, context) => {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const ownerStarterGiven = body.ownerStarterIncludedUsdMicros !== undefined;
  const builderStarterGiven = body.builderStarterCreditUsdMicros !== undefined;
  if (!ownerStarterGiven && !builderStarterGiven) {
    return NextResponse.json(
      { error: "Set ownerStarterIncludedUsdMicros, builderStarterCreditUsdMicros, or both" },
      { status: 400 },
    );
  }
  const micros = readMicros(body.ownerStarterIncludedUsdMicros);
  if (ownerStarterGiven && !micros) {
    return NextResponse.json(
      { error: "ownerStarterIncludedUsdMicros must be a non-negative integer string" },
      { status: 400 },
    );
  }
  const builderMicros = readMicros(body.builderStarterCreditUsdMicros);
  if (builderStarterGiven && !builderMicros) {
    return NextResponse.json(
      { error: "builderStarterCreditUsdMicros must be a non-negative integer string" },
      { status: 400 },
    );
  }

  const nameRaw = readOptionalStringField(body, "ownerStarterPlanName");
  let ownerStarterPlanName: string | undefined;
  if (nameRaw !== undefined) {
    try {
      ownerStarterPlanName = normalizeOwnerStarterPlanName(nameRaw);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 400 },
      );
    }
  }

  const resyncSubscribers = body.resync === true || body.resyncSubscribers === true;

  let builderStarter: Record<string, unknown> = {};
  if (builderMicros) {
    try {
      const stored = await setBuilderStarterCredit({
        builderStarterCreditUsdMicros: builderMicros,
        updatedBy: context.admin.id,
      });
      builderStarter = {
        builderStarterCreditUsdMicros: stored.builderStarterCreditUsdMicros.toString(),
        builderStarterCreditSource: stored.source,
      };
    } catch {
      console.error("Admin platform builder starter credit PATCH failed");
      return NextResponse.json({ error: "Failed to update builders' starter credit" }, { status: 500 });
    }
  }
  if (!micros) {
    return NextResponse.json(builderStarter);
  }

  try {
    const result = await republishPlatformOwnerAllowancePlans({
      ownerStarterIncludedUsdMicros: micros,
      ownerStarterPlanName,
      updatedBy: context.admin.id,
      resyncSubscribers,
    });
    return NextResponse.json({
      ...builderStarter,
      ownerStarterIncludedUsdMicros: result.ownerStarterIncludedUsdMicros,
      ownerStarterPlanName: result.ownerStarterPlanName,
      source: "db" as const,
      planKey: result.planKey,
      openmeterPlanId: result.openmeterPlanId,
      ownerPaidPlanKey: result.ownerPaidPlanKey,
      ownerPaidOpenmeterPlanId: result.ownerPaidOpenmeterPlanId,
      ownerPaidIncludedUsdMicros: result.ownerPaidIncludedUsdMicros,
      resyncSubscribers: result.resyncSubscribers,
      migrate: result.migrate,
      warnings: result.warnings,
    });
  } catch {
    console.error("Admin platform billing PATCH failed");
    return NextResponse.json(
      { error: "Failed to update platform Owner Starter default" },
      { status: 500 },
    );
  }
});
