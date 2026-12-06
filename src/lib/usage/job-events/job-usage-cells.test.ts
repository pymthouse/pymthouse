import assert from "node:assert/strict";
import test from "node:test";

import type { MeterQueryRow } from "@openmeter/sdk";

import {
  jobDashboardUsage,
  jobIdentityTotals,
  jobUsageByAppModel,
  jobUsageByDayAppModel,
  jobUsageByUser,
  jobUsageCells,
} from "@/lib/usage/job-events/job-usage-cells";

const APP = "app_45fb59e082aa86b50533ccdf";
const CHAT = "blueclaw/chat/qwen4-35b-a3b";
const MODEL = "Qwen4-35B-A3B";

function row(
  value: number | string,
  day: string,
  group: { user?: string; app?: string; model?: string; client?: string } = {},
): MeterQueryRow {
  return {
    value: value as number,
    windowStart: new Date(`${day}T00:00:00Z`),
    windowEnd: new Date(`${day}T23:59:59Z`),
    subject: "sbx_eu_1",
    groupBy: {
      client_id: group.client ?? APP,
      external_user_id: group.user ?? "router-smoke",
      app: group.app ?? CHAT,
      model: group.model ?? MODEL,
    },
  };
}

/** What staging's meters held for the smoke payer on 2026-12-05 and 2026-12-06. */
const STAGING = {
  livepeer_job_deliveries: [row("3", "2026-12-05"), row("2", "2026-12-06")],
  livepeer_job_delivered_ms: [row("1537", "2026-12-05"), row("1238", "2026-12-06")],
  livepeer_job_wholesale_usd: [row("0.000032916612135703", "2026-12-05"), row("0.00000293170250493", "2026-12-06")],
  livepeer_job_input_tokens: [row("63", "2026-12-05"), row("67", "2026-12-06")],
  livepeer_job_output_tokens: [row("12", "2026-12-05"), row("18", "2026-12-06")],
};

test("a payer's job usage totals its deliveries, tokens, run time and exact wholesale spend", () => {
  const cells = jobUsageCells({ clientId: APP, rows: STAGING });
  assert.deepEqual(jobUsageByUser(cells), [
    {
      externalUserId: "router-smoke",
      requestCount: 5,
      // 0.000035848314640633 USD, rounded half-up once for the row.
      networkFeeUsdMicros: "36",
      measures: { inputTokens: 130, outputTokens: 30, deliveredMs: 2775 },
    },
  ]);
});

test("spend is summed before it is rounded, and a number value is read as exactly as a string", () => {
  const cells = jobUsageCells({
    clientId: APP,
    rows: {
      livepeer_job_deliveries: [row(3, "2026-12-06")],
      // Three sub-micro jobs: 0.0000004 each would round to 0 one by one, 1 micro together.
      livepeer_job_wholesale_usd: [
        row(0.0000004, "2026-12-06", { model: "a" }),
        row("0.0000004", "2026-12-06", { model: "b" }),
        row(4e-7, "2026-12-06", { model: "c" }),
      ],
    },
  });
  assert.equal(jobUsageByUser(cells)[0].networkFeeUsdMicros, "1");
  assert.deepEqual(
    jobUsageByAppModel(cells).map((r) => [r.modelId, r.networkFeeUsdMicros]),
    [
      [MODEL, "0"],
      ["a", "0"],
      ["b", "0"],
      ["c", "0"],
    ],
  );
});

test("a payer with no token-priced jobs has no tokens, not unknown ones", () => {
  const cells = jobUsageCells({
    clientId: APP,
    rows: { livepeer_job_deliveries: [row("4", "2026-12-06")], livepeer_job_delivered_ms: [row("900", "2026-12-06")] },
  });
  assert.deepEqual(jobUsageByUser(cells)[0].measures, { inputTokens: 0, outputTokens: 0, deliveredMs: 900 });
});

test("rows of another app, without a payer or without a window are dropped", () => {
  const stray = { ...row("9", "2026-12-06"), windowStart: undefined as unknown as Date };
  const cells = jobUsageCells({
    clientId: APP,
    rows: {
      livepeer_job_deliveries: [
        row("1", "2026-12-06"),
        row("7", "2026-12-06", { client: "app_other" }),
        row("8", "2026-12-06", { user: "" }),
        stray,
      ],
    },
  });
  assert.deepEqual(
    jobUsageByUser(cells).map((r) => r.requestCount),
    [1],
  );
});

test("one payer is matched exactly on the token's external_user_id", () => {
  const rows = { livepeer_job_deliveries: [row("1", "2026-12-06", { user: "alice" }), row("2", "2026-12-06", { user: "bob" })] };
  assert.deepEqual(
    jobUsageByUser(jobUsageCells({ clientId: APP, externalUserId: " bob ", rows })).map((r) => r.externalUserId),
    ["bob"],
  );
  assert.equal(jobUsageCells({ clientId: APP, externalUserId: "Bob", rows }).length, 0);
});

test("rows roll up by job app and model, and by day", () => {
  const rows = {
    livepeer_job_deliveries: [
      row("3", "2026-12-05"),
      row("2", "2026-12-06"),
      row("1", "2026-12-06", { user: "alice" }),
      row("4", "2026-12-06", { app: "blueclaw/image", model: "flux" }),
    ],
  };
  const cells = jobUsageCells({ clientId: APP, rows });
  assert.deepEqual(
    jobUsageByAppModel(cells).map((r) => [r.pipeline, r.modelId, r.requestCount]),
    [
      [CHAT, MODEL, 6],
      ["blueclaw/image", "flux", 4],
    ],
  );
  assert.deepEqual(
    jobUsageByDayAppModel(cells).map((r) => [r.date, r.pipeline, r.requestCount]),
    [
      ["2026-12-05", CHAT, 3],
      ["2026-12-06", CHAT, 3],
      ["2026-12-06", "blueclaw/image", 4],
    ],
  );
});

test("identity totals take run time as billable seconds and the last day a job was delivered", () => {
  const cells = jobUsageCells({
    clientId: APP,
    rows: {
      ...STAGING,
      // A cost correction on a later day with no delivery does not move last-active.
      livepeer_job_wholesale_usd: [...STAGING.livepeer_job_wholesale_usd, row("-0.000000001", "2026-12-07")],
    },
  });
  assert.deepEqual(jobIdentityTotals(cells), [
    {
      externalUserId: "router-smoke",
      requestCount: 5,
      networkFeeUsdMicros: "36",
      billableSecs: "2.775",
      lastActiveDate: "2026-12-06",
    },
  ]);
});

test("the dashboard view rolls the same cells up by payer, model and day", () => {
  const cells = jobUsageCells({
    clientId: APP,
    rows: {
      ...STAGING,
      livepeer_job_deliveries: [...STAGING.livepeer_job_deliveries, row("4", "2026-12-06", { user: "alice", app: "blueclaw/image", model: "flux" })],
    },
  });
  const dashboard = jobDashboardUsage(cells);
  assert.deepEqual([...dashboard.requestsByDay], [
    ["2026-12-05", 3],
    ["2026-12-06", 6],
  ]);
  assert.deepEqual(
    dashboard.byUserPipelineModel.map((r) => [r.externalUserId, r.pipeline, r.modelId, r.requestCount, r.networkFeeUsdMicros]),
    [
      ["router-smoke", CHAT, MODEL, 5, "36"],
      ["alice", "blueclaw/image", "flux", 4, "0"],
    ],
  );
  assert.deepEqual(
    dashboard.byDailyUser?.map((r) => [r.externalUserId, r.date, r.requestCount]),
    [
      ["router-smoke", "2026-12-05", 3],
      ["router-smoke", "2026-12-06", 2],
      ["alice", "2026-12-06", 4],
    ],
  );
  assert.deepEqual(
    dashboard.byPipelineModel.map((r) => [r.pipeline, r.requestCount]),
    [
      [CHAT, 5],
      ["blueclaw/image", 4],
    ],
  );
  assert.equal(dashboard.byDailyPipeline.length, 3);
  assert.equal(dashboard.byUser.length, 2);
});
