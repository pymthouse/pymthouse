import assert from "node:assert/strict";
import test from "node:test";

import {
  fetchDiscoveredOrchestrators,
  readDiscoveryUrl,
  setFetchDiscoveredOrchestratorsForTests,
} from "@/lib/discovery/discovery-source";

const DISCOVERY = "https://signer.example/discover-orchestrators";
const ROWS = [{ address: "https://o1", last_seen: "2026-12-06T03:33:10Z", runners: [{ app: "text-to-image" }] }];

/** Runs `fn` with these env values and `fetch` answering from `answers` in turn, then restores both. */
async function withDiscovery(
  env: Record<string, string | undefined>,
  answers: Array<() => Response>,
  fn: (calls: string[]) => Promise<void>,
): Promise<void> {
  const priorEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const priorFetch = globalThis.fetch;
  const calls: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const answer = answers.shift();
    if (!answer) throw new Error("unexpected fetch");
    return answer();
  }) as typeof fetch;
  setFetchDiscoveredOrchestratorsForTests(null);
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = priorFetch;
    setFetchDiscoveredOrchestratorsForTests(null);
    for (const [k, v] of Object.entries(priorEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

test("without DISCOVERY_URL, discovery is the client signer's own /discover-orchestrators", async () => {
  await withDiscovery({ DISCOVERY_URL: undefined, PYMTHOUSE_CLIENT_SIGNER_API_URL: "https://client-signer.example" }, [], async () => {
    assert.equal(readDiscoveryUrl(), "https://client-signer.example/discover-orchestrators");
  });
});

test("discovery is read from DISCOVERY_URL and kept for a minute", async () => {
  await withDiscovery({ DISCOVERY_URL: DISCOVERY }, [json(ROWS)], async (calls) => {
    const first = await fetchDiscoveredOrchestrators();
    const second = await fetchDiscoveredOrchestrators();
    assert.deepEqual(calls, [DISCOVERY]);
    assert.equal(second, first);
    assert.deepEqual(first.map((o) => [o.address, o.runners.map((r) => r.capability)]), [["https://o1", ["text-to-image"]]]);
  });
});

test("a failed read is retried once", async () => {
  await withDiscovery({ DISCOVERY_URL: DISCOVERY }, [json({}, 502), json(ROWS)], async (calls) => {
    assert.equal((await fetchDiscoveredOrchestrators()).length, 1);
    assert.equal(calls.length, 2);
  });
});

test("two failed reads, or a body that is not a list, are errors and are not kept", async () => {
  await withDiscovery({ DISCOVERY_URL: DISCOVERY }, [json({}, 502), json({}, 503)], async () => {
    await assert.rejects(fetchDiscoveredOrchestrators(), /Discovery failed: Discovery returned HTTP 503/);
  });
  await withDiscovery({ DISCOVERY_URL: DISCOVERY }, [json({ orchestrators: [] }), json(ROWS)], async (calls) => {
    await assert.rejects(fetchDiscoveredOrchestrators(), /not an array/);
    assert.equal((await fetchDiscoveredOrchestrators()).length, 1);
    assert.equal(calls.length, 2);
  });
});

test("a stub replaces the network in tests", async () => {
  await withDiscovery({ DISCOVERY_URL: DISCOVERY }, [], async (calls) => {
    setFetchDiscoveredOrchestratorsForTests(async () => []);
    assert.deepEqual(await fetchDiscoveredOrchestrators(), []);
    assert.equal(calls.length, 0);
  });
});
