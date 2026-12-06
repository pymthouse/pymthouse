/**
 * Orchestrators as the network's discovery lists them, from `GET {signer}/discover-orchestrators`.
 *
 * Two row shapes are read:
 * - the signer's discovery (livepeer/node in front of PymtHouse's discovery service):
 *   `{ address, last_seen, runners: [{ app, version?, mode, capacity_available, price_info, observed_at }] }`,
 *   where a runner's `app` is its capability (`blueclaw/chat/qwen4-35b-a3b`, `text-to-image`);
 * - the older rows, `{ address, capabilities: ["pipeline/model", …] }`, with no runner detail.
 */

export type DiscoveredRunner = {
  /** The capability a caller asks for: the runner's `app`. */
  capability: string;
  version: string | null;
  /** `single-shot` or `persistent`, when discovery says. */
  mode: string | null;
  capacityAvailable: number | null;
  priceUsd: number | null;
  /** What the price is per: `fixed`, `seconds`, `tokens`, … */
  priceUnit: string | null;
  observedAt: string | null;
};

export type DiscoveredOrchestrator = {
  address: string;
  lastSeen: string | null;
  runners: DiscoveredRunner[];
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finite(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function runnerFrom(raw: unknown): DiscoveredRunner | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const capability = text(r.app);
  if (!capability) return null;
  const price = r.price_info && typeof r.price_info === "object" ? (r.price_info as Record<string, unknown>) : {};
  return {
    capability,
    version: text(r.version),
    mode: text(r.mode),
    capacityAvailable: finite(r.capacity_available),
    priceUsd: finite(price.price_usd),
    priceUnit: text(price.unit),
    observedAt: text(r.observed_at),
  };
}

function capabilityOnly(capability: unknown): DiscoveredRunner | null {
  const name = text(capability);
  if (!name) return null;
  return { capability: name, version: null, mode: null, capacityAvailable: null, priceUsd: null, priceUnit: null, observedAt: null };
}

/** The signer's runner rows, else the older bare capability names. */
function runnersFrom(o: Record<string, unknown>): Array<DiscoveredRunner | null> {
  if (Array.isArray(o.runners)) return o.runners.map(runnerFrom);
  if (Array.isArray(o.capabilities)) return o.capabilities.map(capabilityOnly);
  return [];
}

function orchestratorFrom(raw: unknown): DiscoveredOrchestrator | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const address = text(o.address) ?? text(o.url) ?? "";
  const runners = runnersFrom(o);
  return {
    address,
    lastSeen: text(o.last_seen),
    runners: runners.filter((r): r is DiscoveredRunner => r !== null),
  };
}

/** A discovery response as orchestrators; throws when it is not a list. */
export function parseDiscoveredOrchestrators(raw: unknown): DiscoveredOrchestrator[] {
  if (!Array.isArray(raw)) {
    throw new TypeError("Discovery response is not an array");
  }
  return raw.map(orchestratorFrom).filter((o): o is DiscoveredOrchestrator => o !== null);
}

/** Every capability any orchestrator offers. */
export function discoveredCapabilities(orchestrators: readonly DiscoveredOrchestrator[]): string[] {
  return orchestrators.flatMap((o) => o.runners.map((r) => r.capability));
}
