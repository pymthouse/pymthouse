import assert from "node:assert/strict";
import test from "node:test";

import {
  fundDepositAndReserve,
  getEthAddr,
  getSenderInfo,
} from "@/lib/signer-funding";

const ADDRESS = "0x102148dB7fCFf62D55408D5c2121552f88DC4A20";

function useSignerEnv(
  t: test.TestContext,
  env: { url?: string; cliUrl?: string; token?: string },
) {
  const previous = {
    url: process.env.SIGNER_FUNDING_URL,
    cliUrl: process.env.SIGNER_CLI_URL,
    token: process.env.SIGNER_FUNDING_TOKEN,
  };
  if (env.url === undefined) delete process.env.SIGNER_FUNDING_URL;
  else process.env.SIGNER_FUNDING_URL = env.url;
  if (env.cliUrl === undefined) delete process.env.SIGNER_CLI_URL;
  else process.env.SIGNER_CLI_URL = env.cliUrl;
  if (env.token === undefined) delete process.env.SIGNER_FUNDING_TOKEN;
  else process.env.SIGNER_FUNDING_TOKEN = env.token;
  t.after(() => {
    process.env.SIGNER_FUNDING_URL = previous.url;
    process.env.SIGNER_CLI_URL = previous.cliUrl;
    process.env.SIGNER_FUNDING_TOKEN = previous.token;
  });
}

function mockFetch(
  t: test.TestContext,
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    seen.push({ url: input, init });
    return respond(input, init);
  });
  return seen;
}

test("getEthAddr reads the dedicated signer origin", async (t) => {
  useSignerEnv(t, {
    url: "https://signer.example/",
    token: " funding-token ",
  });
  const seen = mockFetch(t, () => Response.json({ address: ` ${ADDRESS} ` }));
  assert.equal(await getEthAddr(), ADDRESS);
  const [{ url, init }] = seen;
  assert.equal(url, "https://signer.example/account");
  assert.equal(init.method, "GET");
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer funding-token");
  assert.equal(new Headers(init.headers).has("content-type"), false);
});

test("getEthAddr falls back to the CLI origin without the CLI prefix", async (t) => {
  useSignerEnv(t, {
    cliUrl: "https://signer.example/__signer_cli",
    token: "funding-token",
  });
  mockFetch(t, () => Response.json({ address: ADDRESS }));
  assert.equal(await getEthAddr(), ADDRESS);
});

test("getEthAddr returns null for a non-address and for a failed read", async (t) => {
  useSignerEnv(t, { url: "https://signer.example", token: "funding-token" });
  mockFetch(t, () => Response.json({ address: "not-an-address" }));
  assert.equal(await getEthAddr(), null);

  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("network down");
  });
  assert.equal(await getEthAddr(), null);

  t.mock.method(globalThis, "fetch", async () => new Response("missing", { status: 404 }));
  assert.equal(await getEthAddr(), null);

  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 500 }));
  assert.equal(await getEthAddr(), null);
});

test("getEthAddr rethrows a missing funding token", async (t) => {
  useSignerEnv(t, { url: "https://signer.example" });
  await assert.rejects(getEthAddr(), /SIGNER_FUNDING_TOKEN is not set/);
});

test("getSenderInfo maps ticketbroker balances and defaults missing fields", async (t) => {
  useSignerEnv(t, { url: "https://signer.example", token: "funding-token" });
  mockFetch(t, () =>
    Response.json({
      depositWei: "10",
      reserveWei: "20",
      withdrawRound: "3",
    }),
  );
  assert.deepEqual(await getSenderInfo(), {
    deposit: "10",
    withdrawRound: "3",
    reserve: { fundsRemaining: "20", claimedInCurrentRound: "0" },
  });

  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.deepEqual(await getSenderInfo(), {
    deposit: "0",
    withdrawRound: "0",
    reserve: { fundsRemaining: "0", claimedInCurrentRound: "0" },
  });
});

test("getSenderInfo returns null when the signer read fails", async (t) => {
  useSignerEnv(t, { url: "https://signer.example", token: "funding-token" });
  mockFetch(t, () => Promise.reject(new Error("network down")));
  assert.equal(await getSenderInfo(), null);
});

test("getSenderInfo rethrows a missing funding token", async (t) => {
  useSignerEnv(t, { url: "https://signer.example" });
  await assert.rejects(getSenderInfo(), /SIGNER_FUNDING_TOKEN is not set/);
});

test("fundDepositAndReserve posts both amounts and waits for the receipt", async (t) => {
  useSignerEnv(t, { url: "https://signer.example", token: "funding-token" });
  const seen = mockFetch(t, () => new Response("", { status: 200 }));
  await fundDepositAndReserve("100", "200");
  const [{ url, init }] = seen;
  assert.equal(url, "https://signer.example/ticketbroker/fund");
  assert.equal(init.method, "POST");
  assert.equal(init.body, JSON.stringify({ depositWei: "100", reserveWei: "200" }));
  assert.equal(new Headers(init.headers).get("content-type"), "application/json");
  assert.ok(init.signal);
});

test("fundDepositAndReserve reports the signer status and body", async (t) => {
  useSignerEnv(t, { url: "https://signer.example", token: "funding-token" });
  mockFetch(
    t,
    () => new Response("not found", { status: 404 }),
  );
  await assert.rejects(
    fundDepositAndReserve("1", "0"),
    /signer POST \/ticketbroker\/fund failed: 404 — not found/,
  );

  t.mock.method(globalThis, "fetch", async () => new Response("  ", { status: 502 }));
  await assert.rejects(
    fundDepositAndReserve("1", "0"),
    /signer POST \/ticketbroker\/fund failed: 502$/,
  );
});
