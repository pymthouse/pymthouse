/**
 * Matching a requested capability against what discovery offers, in any spelling a caller may use.
 *
 * Discovery's capabilities (a runner's `app`) are either `pipeline/model`
 * (`livepeer-example/hello-world`, `blueclaw/chat/qwen4-35b-a3b`) or a bare token where the
 * pipeline is the model (`text-to-image`). A request is split the same way (`splitCapability`),
 * and match keys are emitted in every spelling a caller may legitimately use —
 * canonical slash, bare token, and the legacy `|` / `:` forms — and matched by literal lookup;
 * `pipeline/*` matches every model of a pipeline.
 *
 * The requested string is never rewritten. Colons are legal *inside* capability
 * names in this ecosystem (`openai:images.generations`, `video:transcode`), so a
 * colon split is only ever an additional wildcard candidate, evaluated after all
 * literal lookups have missed.
 */

import { splitCapability } from "@/lib/network-catalog";

export type CapabilityParts = {
  pipeline: string;
  modelId: string;
};

/** A `modelId` meaning "every model under this pipeline". */
export const CAPABILITY_WILDCARD = "*";

const SEPARATORS = ["/", "|", ":"] as const;

/** Every key spelling one capability answers to. */
function matchKeysForCapability(
  pipeline: string,
  modelId: string,
): string[] {
  const keys: string[] = SEPARATORS.map((sep) => `${pipeline}${sep}${modelId}`);
  // Bare wire token: `splitCapability` yields pipeline === model for names with
  // no separating slash, so the parts round-trip to the original token.
  if (pipeline === modelId) keys.push(pipeline);
  return keys;
}

/** The keys a set of capabilities answers to, for `capabilityMatches`. */
export function capabilityMatchKeys(
  capabilities: CapabilityParts[],
): Set<string> {
  const keys = new Set<string>();
  for (const capability of capabilities ?? []) {
    const pipeline = capability?.pipeline?.trim();
    const modelId = capability?.modelId?.trim();
    if (!pipeline || !modelId) continue;
    for (const key of matchKeysForCapability(pipeline, modelId)) {
      keys.add(key);
    }
  }
  return keys;
}

export type CanonicalCapability = {
  /** Caller's string, trimmed. Used for literal lookups — never a rewrite. */
  raw: string;
  /** Canonical split; `pipeline === modelId` for a bare token. */
  pipeline: string;
  modelId: string;
  /**
   * Pipelines this request could belong to, for `modelId: "*"` keys.
   * Canonical split first, then the legacy `|` and `:` prefixes. The colon
   * prefix is additive only: `openai:images.generations` matches its literal
   * key first and is never mangled into pipeline `openai`.
   */
  pipelineCandidates: string[];
};

/** Parse a requested capability into canonical parts + wildcard candidates. */
export function canonicalizeCapability(
  capability: string,
): CanonicalCapability | null {
  if (typeof capability !== "string") return null;
  const raw = capability.trim();
  if (!raw) return null;

  const split = splitCapability(raw);
  if (!split) return null;

  const pipelineCandidates: string[] = [];
  const addCandidate = (value: string) => {
    const trimmed = value.trim();
    if (trimmed && !pipelineCandidates.includes(trimmed)) {
      pipelineCandidates.push(trimmed);
    }
  };

  addCandidate(split.pipeline);
  const pipeIdx = raw.indexOf("|");
  if (pipeIdx > 0) addCandidate(raw.slice(0, pipeIdx));
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) addCandidate(raw.slice(0, colonIdx));

  return {
    raw,
    pipeline: split.pipeline,
    modelId: split.model,
    pipelineCandidates,
  };
}

/** Whether `capability` answers to any of `keys` (from `capabilityMatchKeys`). */
export function capabilityMatches(
  capability: string,
  keys: Set<string>,
): boolean {
  const canonical = canonicalizeCapability(capability);
  if (!canonical) return false;

  // 1. Literal request string. Covers slash, bare-token, `|` and `:` spellings,
  //    including capability names that legitimately contain colons.
  if (keys.has(canonical.raw)) return true;

  // 2. Canonical split re-spelled into the other separators, so a slash request
  //    still resolves against a key in a legacy spelling.
  for (const sep of SEPARATORS) {
    if (keys.has(`${canonical.pipeline}${sep}${canonical.modelId}`)) {
      return true;
    }
  }

  // 3. Wildcard keys (`modelId: "*"`), last so literals always win.
  for (const pipeline of canonical.pipelineCandidates) {
    for (const sep of SEPARATORS) {
      if (keys.has(`${pipeline}${sep}${CAPABILITY_WILDCARD}`)) return true;
    }
  }

  return false;
}
