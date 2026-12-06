/**
 * The one place PymtHouse reads the network's discovery: `DISCOVERY_URL`, the full
 * `/discover-orchestrators` address of the signer that fronts PymtHouse's discovery service
 * (preview: `https://signer-preview-….up.railway.app/discover-orchestrators`). Without it, the client
 * signer's own `/discover-orchestrators`, as before.
 *
 * The plans page catalog, app manifests and the hosted MCP's network tools all read through here.
 */
import {
  parseDiscoveredOrchestrators,
  type DiscoveredOrchestrator,
} from "@/lib/discovery/discovered-orchestrators";
import { buildDiscoverOrchestratorsUrl } from "@/lib/discovery-service-url";
import { getClientSignerApiUrl } from "@/lib/signer-proxy";

const REQUEST_TIMEOUT_MS = Math.max(
  3000,
  Number.parseInt(process.env.DISCOVERY_CATALOG_REQUEST_TIMEOUT_MS ?? "15000", 10) || 15_000,
);
/** Discovery refreshes its orchestrators every 30 s; a minute old is fresh enough for pages and tools. */
const CACHE_TTL_MS = 60_000;

let cache: { data: DiscoveredOrchestrator[]; expiresAt: number } | null = null;
let fetchForTests: (() => Promise<DiscoveredOrchestrator[]>) | null = null;

/** Tests stub discovery without a network. */
export function setFetchDiscoveredOrchestratorsForTests(
  fetcher: (() => Promise<DiscoveredOrchestrator[]>) | null,
): void {
  fetchForTests = fetcher;
  cache = null;
}

/** The `/discover-orchestrators` address PymtHouse reads and hands out. */
export function readDiscoveryUrl(): string {
  const explicit = process.env.DISCOVERY_URL?.trim();
  if (explicit) return explicit;
  try {
    return buildDiscoverOrchestratorsUrl(getClientSignerApiUrl());
  } catch {
    throw new Error("Discovery is not configured: set DISCOVERY_URL");
  }
}

async function fetchDiscoveryJson(url: string): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Discovery returned HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
    }
  }
  const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
  if (message.includes("timeout") || (lastErr instanceof Error && lastErr.name === "TimeoutError")) {
    throw new Error(`Discovery timed out after ${REQUEST_TIMEOUT_MS}ms`);
  }
  throw new Error(`Discovery failed: ${message}`);
}

/** The network's orchestrators and their runners, at most a minute old. */
export async function fetchDiscoveredOrchestrators(): Promise<DiscoveredOrchestrator[]> {
  if (fetchForTests) return fetchForTests();
  if (cache && cache.expiresAt > Date.now()) return cache.data;
  const data = parseDiscoveredOrchestrators(await fetchDiscoveryJson(readDiscoveryUrl()));
  cache = { data, expiresAt: Date.now() + CACHE_TTL_MS };
  return data;
}
