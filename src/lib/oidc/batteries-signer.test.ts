import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { POST } from "@/app/webhooks/remote-signer/route";
import { mintSignerJwtForExternalUser } from "@/lib/oidc/mint-user-signer-token";

const secret = randomBytes(16).toString("hex");
const token = randomBytes(16).toString("hex");
const key = "lpg_" + randomBytes(18).toString("base64url");
const state = { StateID: "state-1", AuthID: "", FeeUSD: "0.05", Type: "live" };

function setup(t: test.TestContext) {
  const vars: Record<string, string> = {
    SIGNER_BALANCE_AUTHORITY: "batteries", BATTERIES_WEBHOOK_ORIGIN: "http://batteries.test",
    BATTERIES_WEBHOOK_TOKEN: token, WEBHOOK_SECRET: secret,
  };
  const saved = Object.fromEntries(Object.keys(vars).map(name => [name, process.env[name]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function request(caller = secret, actor = key) {
  return new Request("http://localhost/webhooks/remote-signer", {
    method: "POST", headers: { "x-webhook-secret": caller },
    body: JSON.stringify({ headers: { Authorization: [`Bearer ${actor}`], Cookie: ["private"] }, state }),
  });
}

test("the signer receives the Batteries session for the actor, with its unmodified expiry", async t => {
  setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(String(url), "http://batteries.test/v1/signer/authorize");
    assert.deepEqual(init.headers, { "content-type": "application/json", "Livepeer-Clearinghouse-Token": token });
    assert.deepEqual(JSON.parse(String(init.body)), { headers: { Authorization: [`Bearer ${key}`] }, state });
    assert.equal(init.redirect, "error");
    return Response.json({ status: 200, auth_id: "batteries-session", expiry: 0 });
  });
  assert.deepEqual(await (await POST(request())).json(), { status: 200, auth_id: "batteries-session", expiry: 0 });
  assert.equal(fetch.mock.callCount(), 1);
});

test("the signer preserves allocation exhaustion, invalid key, binding and lag denials", async t => {
  setup(t);
  for (const [upstream, expected] of [[402, 483], [401, 401], [403, 403], [503, 503]]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ status: upstream }));
    const result = await POST(request());
    assert.equal(result.status, 200);
    const decision = await result.json();
    assert.equal(decision.status, expected);
    if (expected === 483) assert.equal(decision.code, "insufficient_balance");
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("a missing session, dependency error or missing service credential fails closed", async t => {
  setup(t);
  for (const response of [Response.json({ status: 200, expiry: 0 }), new Response("", { status: 401 }),
    new Response("malformed"), null]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      if (!response) throw new Error("offline");
      return response;
    });
    assert.equal((await (await POST(request())).json()).status, 503);
    fetch.mock.restore();
  }
  delete process.env.BATTERIES_WEBHOOK_TOKEN;
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("no outbound request"));
  assert.equal((await (await POST(request())).json()).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});

test("an untrusted webhook caller and credentials for the legacy issuer stay local", async t => {
  setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("no outbound request"));
  assert.equal((await POST(request("wrong"))).status, 401);
  assert.equal((await (await POST(request(secret, "legacy.jwt.token"))).json()).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the M4 signer credential path cannot trigger OpenMeter provisioning or a card reload at mint", async t => {
  setup(t);
  await assert.rejects(mintSignerJwtForExternalUser({
    publicClientId: "app_test", developerAppId: "app", externalUserId: "actor",
  }), { code: "allocation_key_required", status: 409 });
});
