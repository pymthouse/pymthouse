import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { discoveredCapabilities, parseDiscoveredOrchestrators } from "@/lib/discovery/discovered-orchestrators";
import { readDiscoveryUrl } from "@/lib/discovery/discovery-source";
import { discoveryFreshness, queryOrchestrators } from "@/lib/discovery/query-orchestrators";
import { catalogFromDiscoveryRaw } from "@/lib/network-catalog";

/** Staging's signer `/discover-orchestrators` on 2026-12-06, three orchestrators trimmed to one runner each. */
const STAGING: unknown = JSON.parse(
  readFileSync(join(__dirname, "testdata", "discover-orchestrators.staging-2026-12-06.json"), "utf8"),
);

test("the signer's discovery rows give each runner's app as its capability, with its detail", () => {
  const orchestrators = parseDiscoveredOrchestrators(STAGING);
  assert.deepEqual(discoveredCapabilities(orchestrators), [
    "text-to-image",
    "blueclaw/chat/qwen4-35b-a3b",
    "anlivepeer/chat/gemma4-26b",
  ]);
  assert.deepEqual(orchestrators[1], {
    address: "https://hky.eliteencoder.net:8936",
    lastSeen: "2026-12-06T03:33:10.018458747Z",
    runners: [
      {
        capability: "blueclaw/chat/qwen4-35b-a3b",
        version: "token-smoke",
        mode: "single-shot",
        capacityAvailable: 8,
        priceUsd: null,
        priceUnit: "tokens",
        observedAt: orchestrators[1].runners[0].observedAt,
      },
    ],
  });
});

test("older capability rows still read, with no runner detail", () => {
  const orchestrators = parseDiscoveredOrchestrators([
    { address: "https://o1", capabilities: ["live-video-to-video/streamdiffusion", "", 7] },
    { url: "https://o2", capabilities: null },
    "junk",
  ]);
  assert.deepEqual(
    orchestrators.map((o) => [o.address, o.runners.map((r) => [r.capability, r.mode])]),
    [
      ["https://o1", [["live-video-to-video/streamdiffusion", null]]],
      ["https://o2", []],
    ],
  );
  assert.throws(() => parseDiscoveredOrchestrators({ data: [] }), /not an array/);
});

test("the plans catalog splits each app at its first slash", () => {
  assert.deepEqual(catalogFromDiscoveryRaw(STAGING), [
    { id: "anlivepeer", name: "anlivepeer", models: ["chat/gemma4-26b"] },
    { id: "blueclaw", name: "blueclaw", models: ["chat/qwen4-35b-a3b"] },
    { id: "text-to-image", name: "text-to-image", models: ["text-to-image"] },
  ]);
});

test("an orchestrator query ranks runners by free capacity then price, keyed by the caller's string", () => {
  const orchestrators = parseDiscoveredOrchestrators([
    ...(STAGING as unknown[]),
    {
      address: "https://busy",
      runners: [{ app: "text-to-image", mode: "single-shot", capacity_available: 0, price_info: { price_usd: 0.001 } }],
    },
    {
      address: "https://cheap",
      runners: [{ app: "text-to-image", mode: "single-shot", capacity_available: 1, price_info: { price_usd: 0.01 } }],
    },
  ]);
  const results = queryOrchestrators(orchestrators, ["text-to-image", "blueclaw/*", "nothing/here"], 50);
  assert.deepEqual(
    results["text-to-image"].map((m) => m.address),
    ["https://cheap", "https://ai2.eliteencoder.net:8936", "https://busy"],
  );
  assert.deepEqual(
    results["blueclaw/*"].map((m) => [m.address, m.capability, m.capacity_available, m.price_unit]),
    [["https://hky.eliteencoder.net:8936", "blueclaw/chat/qwen4-35b-a3b", 8, "tokens"]],
  );
  assert.deepEqual(results["nothing/here"], []);
  assert.equal(queryOrchestrators(orchestrators, ["text-to-image"], 1)["text-to-image"].length, 1);
});

test("freshness counts orchestrators and runners and spans their last-seen times", () => {
  const orchestrators = parseDiscoveredOrchestrators([
    ...(STAGING as unknown[]),
    { address: "https://older", last_seen: "2026-12-06T03:00:00Z", runners: [] },
    { address: "https://unknown", last_seen: "not a time", runners: [] },
  ]);
  assert.deepEqual(discoveryFreshness(orchestrators), {
    orchestrators: 5,
    runners: 3,
    newest_seen: "2026-12-06T03:33:10.018458747Z",
    oldest_seen: "2026-12-06T03:00:00Z",
  });
});

test("DISCOVERY_URL, when set, is the discovery address", () => {
  const prior = process.env.DISCOVERY_URL;
  process.env.DISCOVERY_URL = " https://signer.example/discover-orchestrators ";
  try {
    assert.equal(readDiscoveryUrl(), "https://signer.example/discover-orchestrators");
  } finally {
    if (prior === undefined) delete process.env.DISCOVERY_URL;
    else process.env.DISCOVERY_URL = prior;
  }
});
