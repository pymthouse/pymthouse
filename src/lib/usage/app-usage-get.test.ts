import assert from "node:assert/strict";
import test from "node:test";

import { handleAppUsageGet } from "@/lib/usage/app-usage-handlers";
import type { AppUsageRead, UsageReader } from "@/lib/usage/readers/usage-reader";

const APP = { id: "dev_app_1" };

function readerAnswering(read: AppUsageRead) {
  const asked: unknown[] = [];
  const reader: UsageReader = {
    appUsage: async (query) => {
      asked.push(query);
      return read;
    },
    identityTotals: async () => [],
    dashboardUsage: async () => null,
    requestRows: async () => ({ rows: [], configured: true, complete: true }),
  };
  return { readerFor: async () => reader, asked };
}

function get(path: string) {
  return new Request(`http://localhost/api/v1/apps/${APP.id}/usage${path}`);
}

test("usage is read through the app's reader and its body returned as is", async () => {
  const body = { clientId: APP.id, source: "job_events", totals: { requestCount: 5 } };
  const { readerFor, asked } = readerAnswering({ kind: "ok", body });
  const response = await handleAppUsageGet(
    { request: get("?groupBy=user&startDate=2026-12-01&userId=bob"), app: APP },
    readerFor,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), body);
  assert.deepEqual(asked, [
    {
      appId: APP.id,
      startDate: "2026-12-01",
      endDate: null,
      groupBy: "user",
      filterUserId: "bob",
      includeRetail: false,
    },
  ]);
});

test("a grouping the app's meters don't have is a 400 that says so", async () => {
  const { readerFor } = readerAnswering({ kind: "unsupported_group_by", groupBy: "manifest" });
  const response = await handleAppUsageGet({ request: get("?groupBy=manifest"), app: APP }, readerFor);
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, "unsupported_for_job_usage");
});

test("meters that aren't configured are a 503", async () => {
  const { readerFor } = readerAnswering({ kind: "not_configured" });
  const response = await handleAppUsageGet({ request: get(""), app: APP }, readerFor);
  assert.equal(response.status, 503);
});
