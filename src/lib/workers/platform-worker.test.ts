import assert from "node:assert/strict";
import test from "node:test";

import { platformWorker } from "@/lib/workers/platform-worker";
import { isWorkerAudience } from "@/lib/workers/resolve-worker";

const CONFIGURED = {
  ROUTER_ADMIN_URL: "https://worker.example.test/ignored/path",
  ROUTER_ADMIN_TOKEN: "worker-admin",
  ROUTER_TOKEN_AUDIENCE: "https://worker.example.test",
};

function withEnv(t: test.TestContext, values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("the platform worker is configured by its origin, admin key and audience", async (t) => {
  withEnv(t, CONFIGURED);
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    seen.push(input);
    return Response.json([]);
  });
  const worker = platformWorker();
  assert.equal(worker?.kind, "platform");
  assert.equal(worker?.audience, "https://worker.example.test");
  await worker?.admin.served();
  assert.deepEqual(seen, ["https://worker.example.test/v1/served-tenants"], "only the origin of the URL is used");
  assert.equal(isWorkerAudience("https://worker.example.test"), true);
  assert.equal(isWorkerAudience("https://other.example.test"), false);
});

test("without all three settings there is no platform worker and no worker audience", (t) => {
  for (const missing of Object.keys(CONFIGURED)) {
    withEnv(t, { ...CONFIGURED, [missing]: undefined });
    assert.equal(platformWorker(), null, `${missing} unset`);
    assert.equal(isWorkerAudience("https://worker.example.test"), false);
  }
});

test("an admin URL with credentials or another scheme is refused", (t) => {
  withEnv(t, { ...CONFIGURED, ROUTER_ADMIN_URL: "https://user:pass@worker.example.test" });
  assert.throws(() => platformWorker(), /without credentials/);
  withEnv(t, { ...CONFIGURED, ROUTER_ADMIN_URL: "ftp://worker.example.test" });
  assert.throws(() => platformWorker(), /http\(s\) origin/);
});
