import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import {
  resolveBuilderStarterCredit,
  resolvePlatformOwnerStarterDefault,
  setBuilderStarterCredit,
} from "@/lib/billing/platform-owner-starter-default";
import { republishPlatformOwnerAllowancePlans } from "@/lib/billing/republish-platform-owner-allowance-plans";
import { parsePlatformBillingPatch } from "@/lib/billing/platform-billing-patch";
import {
  OWNER_PAID_PLAN_KEY,
  peekOwnerPaidPlanPublished,
} from "@/lib/openmeter/owner-paid-plan";
import { OWNER_STARTER_PLAN_KEY } from "@/lib/openmeter/owner-starter-key";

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

  const parsed = parsePlatformBillingPatch(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { ownerStarter, builderStarterCreditUsdMicros } = parsed.value;

  let builderStarter: Record<string, unknown> = {};
  if (builderStarterCreditUsdMicros) {
    try {
      const stored = await setBuilderStarterCredit({ builderStarterCreditUsdMicros, updatedBy: context.admin.id });
      builderStarter = {
        builderStarterCreditUsdMicros: stored.builderStarterCreditUsdMicros.toString(),
        builderStarterCreditSource: stored.source,
      };
    } catch {
      console.error("Admin platform builder starter credit PATCH failed");
      return NextResponse.json({ error: "Failed to update builders' starter credit" }, { status: 500 });
    }
  }
  if (!ownerStarter) {
    return NextResponse.json(builderStarter);
  }

  try {
    const result = await republishPlatformOwnerAllowancePlans({ ...ownerStarter, updatedBy: context.admin.id });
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
