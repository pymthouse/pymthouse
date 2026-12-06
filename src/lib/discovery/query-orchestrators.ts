/**
 * The hosted MCP's orchestrator query and freshness, over discovery's rows (`fetchDiscoveredOrchestrators`).
 * Pure: the caller has already filtered the requested capabilities to the app's allowlist.
 */
import type { DiscoveredOrchestrator, DiscoveredRunner } from "@/lib/discovery/discovered-orchestrators";
import { canonicalizeCapability, capabilityAllowKeys, isCapabilityAllowed } from "@/lib/mcp/capability-allow";

export type OrchestratorMatch = {
  address: string;
  capability: string;
  version: string | null;
  mode: string | null;
  capacity_available: number | null;
  price_usd: number | null;
  price_unit: string | null;
  observed_at: string | null;
};

function orchestratorMatch(address: string, runner: DiscoveredRunner): OrchestratorMatch {
  return {
    address,
    capability: runner.capability,
    version: runner.version,
    mode: runner.mode,
    capacity_available: runner.capacityAvailable,
    price_usd: runner.priceUsd,
    price_unit: runner.priceUnit,
    observed_at: runner.observedAt,
  };
}

/** Most free capacity first, then the cheapest; unknowns last. */
function byAvailabilityThenPrice(a: OrchestratorMatch, b: OrchestratorMatch): number {
  const capacity = (b.capacity_available ?? -1) - (a.capacity_available ?? -1);
  if (capacity !== 0) return capacity;
  return (a.price_usd ?? Number.POSITIVE_INFINITY) - (b.price_usd ?? Number.POSITIVE_INFINITY);
}

/**
 * For each requested capability (keyed by the caller's own string), the orchestrators whose runners offer
 * it, ranked, at most `topN`. A request matches in any spelling the app manifest accepts, `pipeline/*`
 * included.
 */
export function queryOrchestrators(
  orchestrators: readonly DiscoveredOrchestrator[],
  capabilities: readonly string[],
  topN: number,
): Record<string, OrchestratorMatch[]> {
  const results: Record<string, OrchestratorMatch[]> = {};
  for (const requested of capabilities) {
    const canonical = canonicalizeCapability(requested);
    if (!canonical) continue;
    const keys = capabilityAllowKeys([{ pipeline: canonical.pipeline, modelId: canonical.modelId }]);
    keys.add(canonical.raw);
    const offering = orchestrators.flatMap((o) =>
      o.runners.filter((r) => isCapabilityAllowed(r.capability, keys)).map((r) => orchestratorMatch(o.address, r)),
    );
    results[requested] = offering.toSorted(byAvailabilityThenPrice).slice(0, topN);
  }
  return results;
}

export type DiscoveryFreshness = {
  orchestrators: number;
  runners: number;
  /** Most and least recent `last_seen` across orchestrators; null when discovery gives none. */
  newest_seen: string | null;
  oldest_seen: string | null;
};

export function discoveryFreshness(orchestrators: readonly DiscoveredOrchestrator[]): DiscoveryFreshness {
  const seen = orchestrators
    .map((o) => o.lastSeen)
    .filter((s): s is string => s !== null && !Number.isNaN(Date.parse(s)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    orchestrators: orchestrators.length,
    runners: orchestrators.reduce((n, o) => n + o.runners.length, 0),
    newest_seen: seen.at(-1) ?? null,
    oldest_seen: seen[0] ?? null,
  };
}
