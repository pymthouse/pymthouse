import assert from "node:assert/strict";
import test from "node:test";

import type { MeterQueryRow } from "@openmeter/sdk";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { buildOpenMeterUsageResponse } from "@/lib/openmeter/usage-read";
import type { AppUsageQuery } from "@/lib/usage/build-app-usage-response";
import type { JobMeterQuery } from "@/lib/usage/job-events/query-job-usage";
import { jobEventUsageReader } from "@/lib/usage/readers/job-event-usage-reader";
import { usageReaderForApp } from "@/lib/usage/readers/usage-reader-for-app";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

const APP = "app_45fb59e082aa86b50533ccdf";

function row(value: string, day: string, user: string, model = "Qwen4-35B-A3B"): MeterQueryRow {
  return {
    value: value as unknown as number,
    windowStart: new Date(`${day}T00:00:00Z`),
    windowEnd: new Date(`${day}T23:59:59Z`),
    subject: "sbx_eu_1",
    groupBy: { client_id: APP, external_user_id: user, app: "blueclaw/chat", model },
  };
}

const METERS: Record<string, MeterQueryRow[]> = {
  livepeer_job_deliveries: [row("3", "2026-12-05", "alice"), row("2", "2026-12-06", "bob")],
  livepeer_job_delivered_ms: [row("1500", "2026-12-05", "alice"), row("1200", "2026-12-06", "bob")],
  livepeer_job_wholesale_usd: [row("0.0000329", "2026-12-05", "alice"), row("0.0000029", "2026-12-06", "bob")],
  livepeer_job_input_tokens: [row("63", "2026-12-05", "alice"), row("67", "2026-12-06", "bob")],
  livepeer_job_output_tokens: [row("12", "2026-12-05", "alice"), row("18", "2026-12-06", "bob")],
};

function meters() {
  const asked: { meter: string; query: Record<string, unknown> }[] = [];
  const meterQuery: JobMeterQuery = async (meter, query) => {
    asked.push({ meter, query });
    return METERS[meter] ?? [];
  };
  const reader = jobEventUsageReader({
    meterQuery: () => meterQuery,
    publicClientId: async (appId) => (appId === "dev_1" ? APP : appId),
  });
  return { reader, asked };
}

function query(overrides: Partial<AppUsageQuery> = {}): AppUsageQuery {
  return {
    appId: "dev_1",
    startDate: "2026-12-01T00:00:00Z",
    endDate: "2026-12-31T00:00:00Z",
    groupBy: "none",
    filterUserId: null,
    includeRetail: false,
    ...overrides,
  };
}

test("an M4 app's usage reads its job meters by day, for its public client id", async () => {
  const { reader, asked } = meters();
  const read = await reader.appUsage(query());
  assert.equal(read.kind, "ok");
  assert.deepEqual(
    asked.map((a) => a.meter).sort(),
    [
      "livepeer_job_delivered_ms",
      "livepeer_job_deliveries",
      "livepeer_job_input_tokens",
      "livepeer_job_output_tokens",
      "livepeer_job_wholesale_usd",
    ],
  );
  for (const { query: q } of asked) {
    assert.equal(q.windowSize, "DAY");
    assert.equal(q.clientId, APP);
    assert.deepEqual(q.groupBy, ["client_id", "external_user_id", "app", "model"]);
    assert.equal(q.subject, undefined);
    assert.deepEqual(q.from, new Date("2026-12-01T00:00:00Z"));
  }
  if (read.kind !== "ok") return;
  assert.equal(read.body.source, "job_events");
  assert.deepEqual(read.body.totals, {
    requestCount: 5,
    currency: "USD",
    networkFeeUsdMicros: "36",
    ownerChargeUsdMicros: "36",
    platformFeeUsdMicros: "0",
    inputTokens: 130,
    outputTokens: 30,
    deliveredMs: 2700,
  });
});

test("one payer's usage and its groupings carry tokens per row", async () => {
  const { reader } = meters();
  const byUser = await reader.appUsage(query({ groupBy: "user", filterUserId: "bob" }));
  assert.equal(byUser.kind, "ok");
  if (byUser.kind !== "ok") return;
  assert.deepEqual(byUser.body.byUser, [
    {
      endUserId: "bob",
      externalUserId: "bob",
      userType: "system_managed",
      identifier: "bob",
      currency: "USD",
      networkFeeUsdMicros: "3",
      ownerChargeUsdMicros: "3",
      requestCount: 2,
      inputTokens: 67,
      outputTokens: 18,
      deliveredMs: 1200,
    },
  ]);

  const byModel = await reader.appUsage(query({ groupBy: "pipeline_model" }));
  assert.equal(byModel.kind, "ok");
  if (byModel.kind !== "ok") return;
  assert.deepEqual(byModel.body.byPipelineModel, [
    {
      pipeline: "blueclaw/chat",
      modelId: "Qwen4-35B-A3B",
      currency: "USD",
      requestCount: 5,
      networkFeeUsdMicros: "36",
      ownerChargeUsdMicros: "36",
      inputTokens: 130,
      outputTokens: 30,
      deliveredMs: 2700,
    },
  ]);

  const daily = await reader.appUsage(query({ groupBy: "daily_pipeline", filterUserId: "alice" }));
  assert.equal(daily.kind, "ok");
  if (daily.kind !== "ok") return;
  assert.deepEqual(
    (daily.body.byDailyPipeline as { date: string; requestCount: number }[]).map((r) => [r.date, r.requestCount]),
    [["2026-12-05", 3]],
  );
});

test("job usage has no manifests, and without a hosted OpenMeter it is not configured", async () => {
  const { reader, asked } = meters();
  assert.deepEqual(await reader.appUsage(query({ groupBy: "manifest" })), {
    kind: "unsupported_group_by",
    groupBy: "manifest",
  });
  assert.equal(asked.length, 0);

  const unconfigured = jobEventUsageReader({ meterQuery: () => null, publicClientId: async (id) => id });
  assert.deepEqual(await unconfigured.appUsage(query()), { kind: "not_configured" });
  assert.deepEqual(
    await unconfigured.identityTotals({ appId: "dev_1", startDate: "2026-12-01", endDate: "2026-12-31" }),
    [],
  );
});

test("an M4 app's identities come from its job meters", async () => {
  const { reader } = meters();
  const totals = await reader.identityTotals({ appId: "dev_1", startDate: "2026-12-01", endDate: "2026-12-31" });
  assert.deepEqual(
    totals.map((t) => [t.externalUserId, t.requestCount, t.networkFeeUsdMicros, t.billableSecs, t.lastActiveDate]),
    [
      ["alice", 3, "33", "1.5", "2026-12-05"],
      ["bob", 2, "3", "1.2", "2026-12-06"],
    ],
  );
});

test("an M4 app's dashboard comes from its job meters, one payer's when personal", async () => {
  const { reader, asked } = meters();
  const all = await reader.dashboardUsage({ appId: "dev_1", startDate: "2026-12-01", endDate: "2026-12-31", externalUserId: null });
  assert.deepEqual([...(all?.requestsByDay ?? [])], [
    ["2026-12-05", 3],
    ["2026-12-06", 2],
  ]);
  const bob = await reader.dashboardUsage({ appId: "dev_1", startDate: "2026-12-01", endDate: "2026-12-31", externalUserId: "bob" });
  assert.deepEqual(bob?.byUser.map((r) => r.externalUserId), ["bob"]);
  assert.ok(asked.every((a) => a.query.windowSize === "DAY"));
  const unconfigured = jobEventUsageReader({ meterQuery: () => null, publicClientId: async (id) => id });
  assert.equal(
    await unconfigured.dashboardUsage({ appId: "dev_1", startDate: "2026-12-01", endDate: "2026-12-31", externalUserId: null }),
    null,
  );
});

test("a signed-ticket usage response is unchanged: source openmeter and no job measures", () => {
  const body = buildOpenMeterUsageResponse({
    clientId: "dev_1",
    groupBy: "user",
    rows: [{ externalUserId: "u1", requestCount: 2, networkFeeUsdMicros: "10" }],
  });
  assert.equal(body.source, "openmeter");
  assert.deepEqual(body.totals, {
    requestCount: 2,
    currency: "USD",
    networkFeeUsdMicros: "10",
    ownerChargeUsdMicros: "10",
    platformFeeUsdMicros: "0",
  });
  assert.equal("inputTokens" in (body.byUser as object[])[0], false);
});

test("only an m4 app is read from job events; any other app, or an unknown one, from signed tickets", async () => {
  const jobEvents = { name: "job events" } as unknown as UsageReader;
  const signedTickets = { name: "signed tickets" } as unknown as UsageReader;
  const binding = (authority: AppBalanceBinding["authority"]) =>
    ({ appId: "dev_1", ownerId: "owner_1", authority, m4Tenants: { live: null, sandbox: "t1" } }) as AppBalanceBinding;
  const pick = (found: AppBalanceBinding | null) =>
    usageReaderForApp("dev_1", { loadBinding: async () => found, jobEvents, signedTickets });

  assert.equal(await pick(binding("m4")), jobEvents);
  assert.equal(await pick(binding("openmeter")), signedTickets);
  assert.equal(await pick(null), signedTickets);
});
