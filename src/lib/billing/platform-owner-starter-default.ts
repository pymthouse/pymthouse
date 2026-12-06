import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { platformBillingSettings } from "@/db/schema";
import { OWNER_STARTER_PLAN_NAME } from "@/lib/openmeter/owner-starter-key";

/** Fixed primary key for the singleton platform billing settings row. */
export const PLATFORM_BILLING_SETTINGS_ID = "default";

export const OWNER_STARTER_PLAN_NAME_MAX_LEN = 80;

export type PlatformOwnerStarterSource = "db" | "fallback";

export type ResolvedPlatformOwnerStarterDefault = {
  ownerStarterIncludedUsdMicros: string;
  /** Display / OpenMeter plan name (never empty). */
  ownerStarterPlanName: string;
  source: PlatformOwnerStarterSource;
  updatedBy: string | null;
  updatedAt: string | null;
};

function normalizeMicros(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Normalize a Starter plan display name. Empty / missing → default constant.
 * Throws when a **caller-supplied** name exceeds the max length.
 * @internal Exported for unit tests.
 */
export function normalizeOwnerStarterPlanName(
  raw: string | null | undefined,
): string {
  const trimmed = raw?.trim().replaceAll(/\s+/g, " ") ?? "";
  if (!trimmed) return OWNER_STARTER_PLAN_NAME;
  if (trimmed.length > OWNER_STARTER_PLAN_NAME_MAX_LEN) {
    throw new Error(
      `ownerStarterPlanName must be at most ${OWNER_STARTER_PLAN_NAME_MAX_LEN} characters`,
    );
  }
  return trimmed;
}

/**
 * Read-path coercion for stored names: truncate overlong values instead of
 * throwing so a bad row cannot break billing resolution.
 * @internal Exported for unit tests.
 */
export function coerceOwnerStarterPlanName(
  raw: string | null | undefined,
): string {
  const trimmed = raw?.trim().replaceAll(/\s+/g, " ") ?? "";
  if (!trimmed) return OWNER_STARTER_PLAN_NAME;
  if (trimmed.length > OWNER_STARTER_PLAN_NAME_MAX_LEN) {
    return trimmed.slice(0, OWNER_STARTER_PLAN_NAME_MAX_LEN);
  }
  return trimmed;
}

/**
 * Resolve the platform Owner Starter included allowance + display name.
 *
 * Precedence for micros: DB singleton → `"0"`.
 * Name: DB when set → `OWNER_STARTER_PLAN_NAME`.
 * App/M2M Starter seed uses `defaultStarterIncludedUsdMicros()` only.
 */
export async function resolvePlatformOwnerStarterDefault(): Promise<ResolvedPlatformOwnerStarterDefault> {
  const rows = await db
    .select({
      ownerStarterIncludedUsdMicros:
        platformBillingSettings.ownerStarterIncludedUsdMicros,
      ownerStarterPlanName: platformBillingSettings.ownerStarterPlanName,
      updatedBy: platformBillingSettings.updatedBy,
      updatedAt: platformBillingSettings.updatedAt,
    })
    .from(platformBillingSettings)
    .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID))
    .limit(1);

  const row = rows[0];
  const planName = coerceOwnerStarterPlanName(row?.ownerStarterPlanName);
  const fromDb = normalizeMicros(row?.ownerStarterIncludedUsdMicros);
  if (fromDb != null) {
    return {
      ownerStarterIncludedUsdMicros: fromDb,
      ownerStarterPlanName: planName,
      source: "db",
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  return {
    ownerStarterIncludedUsdMicros: "0",
    ownerStarterPlanName: planName,
    source: "fallback",
    updatedBy: null,
    updatedAt: null,
  };
}

/** Convenience: micros string only. */
export async function resolvePlatformOwnerStarterIncludedUsdMicros(): Promise<string> {
  return (await resolvePlatformOwnerStarterDefault()).ownerStarterIncludedUsdMicros;
}

/** Convenience: display / OpenMeter name only. */
export async function resolvePlatformOwnerStarterPlanName(): Promise<string> {
  return (await resolvePlatformOwnerStarterDefault()).ownerStarterPlanName;
}

/** Upsert the singleton Owner Starter platform default. */
export async function setPlatformOwnerStarterIncludedUsdMicros(input: {
  ownerStarterIncludedUsdMicros: string;
  /** When omitted, keep the existing DB name (or default on first insert). */
  ownerStarterPlanName?: string;
  updatedBy: string;
}): Promise<ResolvedPlatformOwnerStarterDefault> {
  const micros = normalizeMicros(input.ownerStarterIncludedUsdMicros);
  if (!micros) {
    throw new Error("ownerStarterIncludedUsdMicros must be a non-negative integer string");
  }
  const updatedBy = input.updatedBy.trim() || null;
  const now = new Date().toISOString();

  let planName: string;
  if (input.ownerStarterPlanName !== undefined) {
    planName = normalizeOwnerStarterPlanName(input.ownerStarterPlanName);
  } else {
    const existing = await resolvePlatformOwnerStarterDefault();
    planName = existing.ownerStarterPlanName;
  }

  await db
    .insert(platformBillingSettings)
    .values({
      id: PLATFORM_BILLING_SETTINGS_ID,
      ownerStarterIncludedUsdMicros: micros,
      ownerStarterPlanName: planName,
      updatedBy,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: platformBillingSettings.id,
      set: {
        ownerStarterIncludedUsdMicros: micros,
        ownerStarterPlanName: planName,
        updatedBy,
        updatedAt: now,
      },
    });

  return {
    ownerStarterIncludedUsdMicros: micros,
    ownerStarterPlanName: planName,
    source: "db",
    updatedBy,
    updatedAt: now,
  };
}

/** Builders' starter credit when no setting is stored: $5 (owner decision, 2026-12-06). */
export const DEFAULT_BUILDER_STARTER_CREDIT_USD_MICROS = 5_000_000n;

export type ResolvedBuilderStarterCredit = {
  builderStarterCreditUsdMicros: bigint;
  source: PlatformOwnerStarterSource;
};

/** The platform's starter credit for each builder's M4 account (a builder's owner override comes first). */
export async function resolveBuilderStarterCredit(): Promise<ResolvedBuilderStarterCredit> {
  const [row] = await db
    .select({ micros: platformBillingSettings.builderStarterCreditUsdMicros })
    .from(platformBillingSettings)
    .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID))
    .limit(1);
  const stored = normalizeMicros(row?.micros);
  return stored === null
    ? { builderStarterCreditUsdMicros: DEFAULT_BUILDER_STARTER_CREDIT_USD_MICROS, source: "fallback" }
    : { builderStarterCreditUsdMicros: BigInt(stored), source: "db" };
}

/**
 * Store the platform's starter credit for builders. Applies to builders granted after this; a builder's
 * starter credit is granted once. Leaves the Owner Starter (OpenMeter) settings as they are.
 */
export async function setBuilderStarterCredit(input: {
  builderStarterCreditUsdMicros: string;
  updatedBy: string;
}): Promise<ResolvedBuilderStarterCredit> {
  const micros = normalizeMicros(input.builderStarterCreditUsdMicros);
  if (!micros) {
    throw new Error("builderStarterCreditUsdMicros must be a non-negative integer string");
  }
  const updatedBy = input.updatedBy.trim() || null;
  const now = new Date().toISOString();
  await db
    .insert(platformBillingSettings)
    .values({
      id: PLATFORM_BILLING_SETTINGS_ID,
      // A first row keeps the Owner Starter default it had without one ("0").
      ownerStarterIncludedUsdMicros: "0",
      builderStarterCreditUsdMicros: micros,
      updatedBy,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: platformBillingSettings.id,
      set: { builderStarterCreditUsdMicros: micros, updatedBy, updatedAt: now },
    });
  return { builderStarterCreditUsdMicros: BigInt(micros), source: "db" };
}

