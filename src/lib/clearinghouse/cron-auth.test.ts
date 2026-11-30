import assert from "node:assert/strict";
import test from "node:test";

import { POST } from "@/app/api/internal/clearinghouse/reconcile/route";
import { cronBearerAuthorized } from "@/lib/clearinghouse/cron-auth";

test("cron bearer check requires the exact configured secret", () => {
  assert.equal(cronBearerAuthorized("Bearer s3cret", "s3cret"), true);
  assert.equal(cronBearerAuthorized("Bearer s3cre", "s3cret"), false);
  assert.equal(cronBearerAuthorized("Bearer s3cret-longer", "s3cret"), false);
  assert.equal(cronBearerAuthorized("Basic s3cret", "s3cret"), false);
  assert.equal(cronBearerAuthorized(null, "s3cret"), false);
  assert.equal(cronBearerAuthorized("Bearer ", ""), false, "an unset secret never authorizes");
  assert.equal(cronBearerAuthorized("Bearer x", undefined), false);
});

test("reconcile route answers 401 without the cron secret, before touching the database", async (t) => {
  const previous = process.env.CRON_SECRET;
  t.after(() => {
    process.env.CRON_SECRET = previous;
  });
  process.env.CRON_SECRET = "cron-secret";
  const url = "http://localhost/api/internal/clearinghouse/reconcile";
  const attempts: Array<Record<string, string>> = [{}, { authorization: "Bearer wrong" }, { authorization: "cron-secret" }];
  for (const headers of attempts) {
    const response = await POST(new Request(url, { method: "POST", headers }));
    assert.equal(response.status, 401);
  }
  delete process.env.CRON_SECRET;
  const unset = await POST(new Request(url, { method: "POST", headers: { authorization: "Bearer " } }));
  assert.equal(unset.status, 401);
  process.env.CRON_SECRET = "cron-secret";
  const badLimit = await POST(
    new Request(`${url}?limit=0`, { method: "POST", headers: { authorization: "Bearer cron-secret" } }),
  );
  assert.equal(badLimit.status, 400);
});
