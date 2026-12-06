/**
 * Network pipeline catalog: discovery's capabilities (`fetchDiscoveredOrchestrators`), aggregated into
 * pipeline/model entries for the Plans / Network discovery UI and app manifests.
 */

import {
  discoveredCapabilities,
  parseDiscoveredOrchestrators,
} from "@/lib/discovery/discovered-orchestrators";
import { fetchDiscoveredOrchestrators } from "@/lib/discovery/discovery-source";

export interface PipelineCatalogEntry {
  id: string;
  name: string;
  models: string[];
  regions?: string[];
}

let fetchPipelineCatalogForTests: (() => Promise<PipelineCatalogEntry[]>) | null =
  null;

/** Route tests stub the catalog without Module loader hooks. */
export function setFetchPipelineCatalogForTests(
  fetcher: (() => Promise<PipelineCatalogEntry[]>) | null,
): void {
  fetchPipelineCatalogForTests = fetcher;
}

/** Split a capability into pipeline + model (`pipeline/model` or bare name). */
export function splitCapability(capability: string): {
  pipeline: string;
  model: string;
} | null {
  const trimmed = capability.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return { pipeline: trimmed, model: trimmed };
  }
  return {
    pipeline: trimmed.slice(0, slash),
    model: trimmed.slice(slash + 1),
  };
}

function addCapabilityToCatalog(
  byPipeline: Map<string, Set<string>>,
  capability: string,
): void {
  const split = splitCapability(capability);
  if (!split) return;
  let models = byPipeline.get(split.pipeline);
  if (!models) {
    models = new Set();
    byPipeline.set(split.pipeline, models);
  }
  models.add(split.model);
}

function entriesFromPipelineMap(
  byPipeline: Map<string, Set<string>>,
): PipelineCatalogEntry[] {
  const entries: PipelineCatalogEntry[] = [];
  for (const [id, models] of [...byPipeline.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    entries.push({
      id,
      name: id,
      models: [...models].sort((a, b) => a.localeCompare(b)),
    });
  }
  return entries;
}

/**
 * Aggregate a discovery response (either row shape) into catalog entries.
 * Exported for unit tests.
 */
export function catalogFromDiscoveryRaw(raw: unknown): PipelineCatalogEntry[] {
  return catalogFromCapabilities(discoveredCapabilities(parseDiscoveredOrchestrators(raw)));
}

function catalogFromCapabilities(capabilities: readonly string[]): PipelineCatalogEntry[] {
  const byPipeline = new Map<string, Set<string>>();
  for (const capability of capabilities) {
    addCapabilityToCatalog(byPipeline, capability);
  }
  return entriesFromPipelineMap(byPipeline);
}

/** The network pipeline catalog from discovery. */
export async function fetchPipelineCatalog(): Promise<PipelineCatalogEntry[]> {
  if (fetchPipelineCatalogForTests) {
    return fetchPipelineCatalogForTests();
  }
  return catalogFromCapabilities(discoveredCapabilities(await fetchDiscoveredOrchestrators()));
}
