import assert from "node:assert/strict";
import test from "node:test";

import { platformWorker } from "@/lib/workers/platform-worker";
import { isWorkerAudience } from "@/lib/workers/resolve-worker";

const CONFIGURED = {
  ROUTER_ADMIN_URL: "https://worker.example.test",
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

test("the platform worker is configured by its admin URL, admin key and audience", async (t) => {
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
  assert.deepEqual(seen, ["https://worker.example.test/v1/served-tenants"]);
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

test("an admin URL keeps the path the worker serves its engine's routes under", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    seen.push(input);
    return Response.json([]);
  });
  for (const url of ["https://worker.example.test/v2", "https://worker.example.test/v2/", "https://worker.example.test/"]) {
    withEnv(t, { ...CONFIGURED, ROUTER_ADMIN_URL: url });
    await platformWorker()?.admin.served();
  }
  assert.deepEqual(seen, [
    "https://worker.example.test/v2/v1/served-tenants",
    "https://worker.example.test/v2/v1/served-tenants",
    "https://worker.example.test/v1/served-tenants",
  ]);
  // The audience names the worker, not the path its admin routes are under.
  assert.equal(isWorkerAudience("https://worker.example.test"), true);
});

test("an admin URL with credentials, a query, a fragment or another scheme is refused", (t) => {
  for (const url of [
    "https://user:pass@worker.example.test",
    "ftp://worker.example.test",
    "https://worker.example.test/v2?tenant=1",
    "https://worker.example.test/v2#admin",
  ]) {
    withEnv(t, { ...CONFIGURED, ROUTER_ADMIN_URL: url });
    assert.throws(() => platformWorker(), /http\(s\) URL without credentials, query or fragment/, url);
  }
});
