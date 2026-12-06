/**
 * The body of `PATCH /api/v1/admin/billing/platform`: either or both of the Owner Starter (OpenMeter)
 * default and builders' starter credit in their M4 accounts.
 */
import { readOptionalStringField } from "@/lib/billing/owner-tier-body";
import { normalizeOwnerStarterPlanName } from "@/lib/billing/platform-owner-starter-default";

export type OwnerStarterPatch = {
  ownerStarterIncludedUsdMicros: string;
  ownerStarterPlanName: string | undefined;
  resyncSubscribers: boolean;
};

export type PlatformBillingPatch = {
  ownerStarter: OwnerStarterPatch | null;
  builderStarterCreditUsdMicros: string | null;
};

export type ParsedPlatformBillingPatch = { ok: true; value: PlatformBillingPatch } | { ok: false; error: string };

/** A non-negative integer string of USD micros, or null when the value is not one. */
export function readUsdMicros(raw: unknown): string | null {
  let micros: string | null = null;
  if (typeof raw === "string") {
    micros = raw.trim();
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    micros = String(Math.trunc(raw));
  }
  return micros && /^\d+$/.test(micros) ? micros : null;
}

function microsField(body: Record<string, unknown>, field: string): { given: boolean; micros: string | null } {
  return { given: body[field] !== undefined, micros: readUsdMicros(body[field]) };
}

function ownerStarterPatch(body: Record<string, unknown>, micros: string): OwnerStarterPatch | string {
  const nameRaw = readOptionalStringField(body, "ownerStarterPlanName");
  let ownerStarterPlanName: string | undefined;
  try {
    ownerStarterPlanName = nameRaw === undefined ? undefined : normalizeOwnerStarterPlanName(nameRaw);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return {
    ownerStarterIncludedUsdMicros: micros,
    ownerStarterPlanName,
    resyncSubscribers: body.resync === true || body.resyncSubscribers === true,
  };
}

export function parsePlatformBillingPatch(body: Record<string, unknown>): ParsedPlatformBillingPatch {
  const owner = microsField(body, "ownerStarterIncludedUsdMicros");
  const builder = microsField(body, "builderStarterCreditUsdMicros");
  if (!owner.given && !builder.given) {
    return { ok: false, error: "Set ownerStarterIncludedUsdMicros, builderStarterCreditUsdMicros, or both" };
  }
  if (owner.given && !owner.micros) {
    return { ok: false, error: "ownerStarterIncludedUsdMicros must be a non-negative integer string" };
  }
  if (builder.given && !builder.micros) {
    return { ok: false, error: "builderStarterCreditUsdMicros must be a non-negative integer string" };
  }
  const ownerStarter = owner.micros ? ownerStarterPatch(body, owner.micros) : null;
  if (typeof ownerStarter === "string") return { ok: false, error: ownerStarter };
  return { ok: true, value: { ownerStarter, builderStarterCreditUsdMicros: builder.micros } };
}
