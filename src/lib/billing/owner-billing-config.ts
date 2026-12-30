import { eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";

import { db } from "@/db/index";
import { ownerBillingConfig } from "@/db/schema";
import { platformDefaultEndUserCap } from "@/lib/billing/platform-billing-defaults";
import { resolvePlatformOwnerStarterIncludedUsdMicros } from "@/lib/billing/platform-owner-starter-default";
import { isNetworkAgentExternalUserId } from "@/lib/network-agent-id";

/**
 * Per-owner cost-rail overrides.
 *
 * The cost rail is account-level — a developer subscribes to PymtHouse once and
 * every app they own bills against it — so these values live per owner, not per
 * app, and are admin-set. A missing row (the common case) means platform
 * defaults. Connect `application_fee_bps` stays on app billing, not here.
 * See docs/adr-owner-vs-app-billing.md.
 */

export type OwnerBillingOverrides = {
  starterIncludedUsdMicros: string | null;
  endUserCap: number | null;
  note: string | null;
};

export type ResolvedOwnerBilling = {
  starterIncludedUsdMicros: string;
  endUserCap: number;
  /** True when any value came from an override rather than a platform default. */
  hasOverride: boolean;
  note: string | null;
};

function normalizeMicros(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  return trimmed;
}

export async function getOwnerBillingOverrides(
  ownerUserId: string,
): Promise<OwnerBillingOverrides | null> {
  const id = ownerUserId.trim();
  if (!id) return null;
  const rows = await db
    .select({
      starterIncludedUsdMicros: ownerBillingConfig.starterIncludedUsdMicros,
      endUserCap: ownerBillingConfig.endUserCap,
      note: ownerBillingConfig.note,
    })
    .from(ownerBillingConfig)
    .where(eq(ownerBillingConfig.ownerUserId, id))
    .limit(1);
  return rows[0] ?? null;
}

/** Merge overrides onto platform defaults. Pure, so the precedence is testable. */
export function mergeOwnerBilling(
  overrides: OwnerBillingOverrides | null,
  defaults: {
    starterIncludedUsdMicros: string;
    endUserCap: number;
  },
): ResolvedOwnerBilling {
  const starter = normalizeMicros(overrides?.starterIncludedUsdMicros);
  const cap =
    typeof overrides?.endUserCap === "number" && overrides.endUserCap > 0
      ? overrides.endUserCap
      : null;

  return {
    starterIncludedUsdMicros: starter ?? defaults.starterIncludedUsdMicros,
    endUserCap: cap ?? defaults.endUserCap,
    hasOverride: starter !== null || cap !== null,
    note: overrides?.note ?? null,
  };
}

/**
 * Effective cost-rail settings for one owner. A network agent's included
 * allowance is zero, whatever the platform default is.
 */
export async function resolveOwnerBilling(
  ownerUserId: string,
): Promise<ResolvedOwnerBilling> {
  const overrides = await getOwnerBillingOverrides(ownerUserId);
  const isAgent = isNetworkAgentExternalUserId(ownerUserId);
  const merged = mergeOwnerBilling(overrides, {
    // For an agent the included amount is forced to zero after the merge, so
    // this default only matters on the signed-in path; skipping the platform
    // read keeps an agent off the settings table.
    starterIncludedUsdMicros: isAgent
      ? "0"
      : await resolvePlatformOwnerStarterIncludedUsdMicros(),
    endUserCap: platformDefaultEndUserCap(),
  });
  // Enforced after the merge, not only as the default: an override row keyed by
  // an agent id must not grant included credit. The row stays readable — only
  // the included amount is forced to zero.
  if (isAgent) {
    return { ...merged, starterIncludedUsdMicros: "0" };
  }
  return merged;
}

/**
 * Included allowance for one owner's Starter plan.
 *
 * Callers that also need the OpenMeter plan must use the *same* value when
 * resolving the plan key — a local override that is not reflected in the plan
 * would show an allowance OpenMeter will not honour when invoicing.
 */
export async function resolveOwnerStarterIncludedUsdMicros(
  ownerUserId: string,
): Promise<string> {
  return (await resolveOwnerBilling(ownerUserId)).starterIncludedUsdMicros;
}

/**
 * Upsert an owner's overrides. Admin-only at the route layer.
 *
 * Omitted fields keep their previous values; explicit `null` clears an override
 * back to the platform default.
 */
export async function setOwnerBillingOverrides(input: {
  ownerUserId: string;
  starterIncludedUsdMicros?: string | null;
  endUserCap?: number | null;
  note?: string | null;
  updatedBy: string;
}): Promise<void> {
  const now = new Date().toISOString();
  const updatedBy = input.updatedBy.trim() || null;
  const patch: {
    starterIncludedUsdMicros?: string | null;
    endUserCap?: number | null;
    note?: string | null;
    updatedBy: string | null;
    updatedAt: string;
  } = {
    updatedBy,
    updatedAt: now,
  };
  if (input.starterIncludedUsdMicros !== undefined) {
    patch.starterIncludedUsdMicros = normalizeMicros(input.starterIncludedUsdMicros);
  }
  if (input.endUserCap !== undefined) {
    patch.endUserCap = input.endUserCap;
  }
  if (input.note !== undefined) {
    patch.note = input.note?.trim() || null;
  }

  await db
    .insert(ownerBillingConfig)
    .values({
      id: uuidv4(),
      ownerUserId: input.ownerUserId,
      starterIncludedUsdMicros: patch.starterIncludedUsdMicros ?? null,
      endUserCap: patch.endUserCap ?? null,
      note: patch.note ?? null,
      updatedBy,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: ownerBillingConfig.ownerUserId,
      set: patch,
    });
}
