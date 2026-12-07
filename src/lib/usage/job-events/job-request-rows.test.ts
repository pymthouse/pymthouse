import assert from "node:assert/strict";
import test from "node:test";

import {
  collectJobRequestRows,
  type JobEvent,
  type JobPayerRow,
  type JobRequestDeps,
} from "@/lib/usage/job-events/job-request-rows";

const RANGE = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z" };
const VIEWER = "09773ee9-054d-48c6-87db-19038a0ca406";

function delivered(jobId: string, clientId: string, payer: string, time: string): JobEvent {
  return {
    id: `job/${jobId}/delivered`,
    type: "livepeer.job.delivered",
    subject: payer,
    time,
    data: {
      job_id: jobId,
      app: "blueclaw/chat/qwen4-35b-a3b",
      model: "Qwen4-35B-A3B",
      duration_ms: 994,
      usage: { input_tokens: 111240, output_tokens: 78 },
      attributes: { client_id: clientId, external_user_id: payer, billing_subject: payer },
    },
  };
}

function cost(
  jobId: string,
  clientId: string,
  payer: string,
  time: string,
  revision: number,
  feeUsd: string,
  state = "delivered",
): JobEvent {
  return {
    id: `job/${jobId}/cost/${revision}`,
    type: "livepeer.job.cost",
    subject: payer,
    time,
    data: {
      job_id: jobId,
      app: "blueclaw/chat/qwen4-35b-a3b",
      model: "Qwen4-35B-A3B",
      revision,
      state,
      billable: { fee_usd: feeUsd },
      attributes: { client_id: clientId, external_user_id: payer, billing_subject: payer },
    },
  };
}

function payer(clientId: string, externalUserId: string, subject: string, value = 1): JobPayerRow {
  return { value, groupBy: { client_id: clientId, external_user_id: externalUserId, subject } };
}

function fakeDeps(
  rows: JobPayerRow[] | null,
  eventsBySubject: Record<string, JobEvent[]>,
  options: { pageSize?: number; viewerIdentities?: string[]; failing?: string[]; platformApps?: string[] } = {},
) {
  const listed: string[] = [];
  const pageSize = options.pageSize ?? 100;
  const deps: JobRequestDeps = {
    payerRows: async () => rows,
    eventsPage: async (subject, _range, cursor) => {
      listed.push(subject);
      if (options.failing?.includes(subject)) throw new Error(`listing ${subject} failed`);
      const all = eventsBySubject[subject] ?? [];
      const start = cursor ? Number(cursor) : 0;
      const next = start + pageSize;
      return { events: all.slice(start, next), nextCursor: next < all.length ? String(next) : null };
    },
    appNames: async (clientIds) => new Map(clientIds.map((id) => [id, `name-${id}`])),
    viewerIdentities: async () => new Set(options.viewerIdentities ?? [VIEWER]),
    platformClientIds: async () => new Set(options.platformApps ?? ["app_default"]),
  };
  return { deps, listed };
}

test("a delivered job is one row with what it used and what it cost", async () => {
  const { deps } = fakeDeps([payer("app_default", VIEWER, VIEWER)], {
    [VIEWER]: [
      delivered("j1", "app_default", VIEWER, "2026-12-07T08:27:50.000Z"),
      cost("j1", "app_default", VIEWER, "2026-12-07T08:27:51.000Z", 1, "0.000159350194589753"),
    ],
  });
  const read = await collectJobRequestRows(
    { kind: "end_user", clientId: "app_default", externalUserId: VIEWER },
    RANGE,
    deps,
  );
  assert.equal(read.configured, true);
  assert.equal(read.complete, true);
  assert.deepEqual(read.rows, [
    {
      time: "2026-12-07T08:27:50.000Z",
      clientId: "app_default",
      appName: "name-app_default",
      externalUserId: VIEWER,
      gatewayRequestId: "j1",
      pipeline: "blueclaw/chat/qwen4-35b-a3b",
      modelId: "Qwen4-35B-A3B",
      networkFeeUsdMicros: "159.350194589753",
      jobUsage: { inputTokens: 111240, outputTokens: 78, durationMs: 994 },
      jobState: undefined,
      eventId: "job/j1",
    },
  ]);
});

test("a job's fee is the sum of its cost revisions, corrections and exponents included", async () => {
  const { deps } = fakeDeps([payer("app_default", VIEWER, VIEWER)], {
    [VIEWER]: [
      delivered("j1", "app_default", VIEWER, "2026-12-07T08:00:00.000Z"),
      cost("j1", "app_default", VIEWER, "2026-12-07T08:00:01.000Z", 1, "0.002"),
      cost("j1", "app_default", VIEWER, "2026-12-07T08:05:00.000Z", 2, "-0.0005"),
      cost("j1", "app_default", VIEWER, "2026-12-07T08:06:00.000Z", 3, "1.5E-7"),
    ],
  });
  const read = await collectJobRequestRows(
    { kind: "end_user", clientId: "app_default", externalUserId: VIEWER },
    RANGE,
    deps,
  );
  assert.equal(read.rows[0]?.networkFeeUsdMicros, "1500.15");
});

test("a job never delivered is a row with its cost and the engine's last state", async () => {
  const { deps } = fakeDeps([payer("app_default", VIEWER, VIEWER)], {
    [VIEWER]: [
      cost("j2", "app_default", VIEWER, "2026-12-07T08:10:00.000Z", 1, "0", "running"),
      cost("j2", "app_default", VIEWER, "2026-12-07T08:11:00.000Z", 2, "0", "failed"),
    ],
  });
  const [row] = (
    await collectJobRequestRows({ kind: "end_user", clientId: "app_default", externalUserId: VIEWER }, RANGE, deps)
  ).rows;
  assert.equal(row?.time, "2026-12-07T08:10:00.000Z");
  assert.equal(row?.jobState, "failed");
  assert.equal(row?.jobUsage, undefined);
  assert.equal(row?.networkFeeUsdMicros, "0");
});

test("on an app they only use, a developer sees their own jobs, not others paid by the same key", async () => {
  const sharedKey = "sbx_eu_shared";
  const { deps } = fakeDeps(
    [payer("app_default", VIEWER, sharedKey), payer("app_default", "someone-else", sharedKey)],
    {
      [sharedKey]: [
        delivered("mine", "app_default", VIEWER, "2026-12-07T08:00:00.000Z"),
        delivered("theirs", "app_default", "someone-else", "2026-12-07T08:01:00.000Z"),
      ],
    },
  );
  const read = await collectJobRequestRows(
    {
      kind: "developer",
      userId: VIEWER,
      managedClientIds: [],
      memberClientIds: ["app_default"],
      externalUserIds: null,
    },
    RANGE,
    deps,
  );
  assert.deepEqual(read.rows.map((row) => row.gatewayRequestId), ["mine"]);
});

test("on an app they own, a developer sees every payer, or only the ones they pick", async () => {
  const rows = [payer("app_chat", "user-a", "user-a"), payer("app_chat", "user-b", "user-b")];
  const events = {
    "user-a": [delivered("a1", "app_chat", "user-a", "2026-12-07T08:00:00.000Z")],
    "user-b": [delivered("b1", "app_chat", "user-b", "2026-12-07T08:01:00.000Z")],
  };
  const everyone = fakeDeps(rows, events);
  const all = await collectJobRequestRows(
    { kind: "developer", userId: VIEWER, managedClientIds: ["app_chat"], memberClientIds: [], externalUserIds: null },
    RANGE,
    everyone.deps,
  );
  assert.deepEqual(all.rows.map((row) => row.gatewayRequestId).toSorted(), ["a1", "b1"]);

  const picked = fakeDeps(rows, events);
  const one = await collectJobRequestRows(
    {
      kind: "developer",
      userId: VIEWER,
      managedClientIds: ["app_chat"],
      memberClientIds: [],
      externalUserIds: ["user-b"],
    },
    RANGE,
    picked.deps,
  );
  assert.deepEqual(one.rows.map((row) => row.gatewayRequestId), ["b1"]);
  assert.deepEqual(picked.listed, ["user-b"]);
});

test("payers of other apps are never listed", async () => {
  const { deps, listed } = fakeDeps(
    [payer("app_default", VIEWER, VIEWER), payer("app_other", "stranger", "stranger")],
    { [VIEWER]: [], stranger: [delivered("x", "app_other", "stranger", "2026-12-07T08:00:00.000Z")] },
  );
  await collectJobRequestRows({ kind: "end_user", clientId: "app_default", externalUserId: VIEWER }, RANGE, deps);
  assert.deepEqual(listed, [VIEWER]);
});

test("every page of a subject's events is read", async () => {
  const events = Array.from({ length: 5 }, (_, index) =>
    delivered(`j${index}`, "app_default", VIEWER, `2026-12-07T08:0${index}:00.000Z`),
  );
  const { deps, listed } = fakeDeps([payer("app_default", VIEWER, VIEWER)], { [VIEWER]: events }, { pageSize: 2 });
  const read = await collectJobRequestRows(
    { kind: "admin", clientIds: null, externalUserIds: null },
    RANGE,
    deps,
  );
  assert.equal(read.rows.length, 5);
  assert.equal(listed.length, 3);
});

test("without job meters the log is not configured", async () => {
  const { deps } = fakeDeps(null, {});
  assert.deepEqual(
    await collectJobRequestRows({ kind: "admin", clientIds: null, externalUserIds: null }, RANGE, deps),
    { rows: [], configured: false, complete: true },
  );
});

test("a log of every app covers this platform's apps, not another environment's on the same OpenMeter", async () => {
  const { deps, listed } = fakeDeps(
    [payer("app_default", VIEWER, VIEWER), payer("app_staging", "tester", "tester")],
    {
      [VIEWER]: [delivered("ours", "app_default", VIEWER, "2026-12-07T08:00:00.000Z")],
      tester: [delivered("theirs", "app_staging", "tester", "2026-12-07T08:01:00.000Z")],
    },
    { platformApps: ["app_default"] },
  );
  const read = await collectJobRequestRows({ kind: "admin", clientIds: null, externalUserIds: null }, RANGE, deps);
  assert.deepEqual(read.rows.map((row) => row.gatewayRequestId), ["ours"]);
  assert.deepEqual(listed, [VIEWER]);
});

test("a payer whose events can't be listed leaves the log incomplete, not failed", async () => {
  const { deps } = fakeDeps(
    [payer("app_default", VIEWER, VIEWER, 2), payer("app_default", "other", "other", 1)],
    { [VIEWER]: [delivered("j1", "app_default", VIEWER, "2026-12-07T08:00:00.000Z")] },
    { failing: ["other"] },
  );
  const read = await collectJobRequestRows({ kind: "admin", clientIds: ["app_default"], externalUserIds: null }, RANGE, deps);
  assert.deepEqual(read.rows.map((row) => row.gatewayRequestId), ["j1"]);
  assert.equal(read.complete, false);
});

test("a log whose every payer fails is an error", async () => {
  const { deps } = fakeDeps([payer("app_default", VIEWER, VIEWER)], {}, { failing: [VIEWER] });
  await assert.rejects(
    () => collectJobRequestRows({ kind: "end_user", clientId: "app_default", externalUserId: VIEWER }, RANGE, deps),
    /listing .* failed/,
  );
});

test("a payer with more events than one log reads leaves it incomplete, newest kept", async () => {
  const events = Array.from({ length: 25 }, (_, index) =>
    delivered(`j${index}`, "app_default", VIEWER, new Date(Date.UTC(2026, 11, 7, 8, 59 - index)).toISOString()),
  );
  const { deps } = fakeDeps([payer("app_default", VIEWER, VIEWER)], { [VIEWER]: events }, { pageSize: 1 });
  const read = await collectJobRequestRows({ kind: "end_user", clientId: "app_default", externalUserId: VIEWER }, RANGE, deps);
  assert.equal(read.complete, false);
  assert.equal(read.rows.length, 20);
  assert.ok(read.rows.some((row) => row.gatewayRequestId === "j0"));
  assert.ok(!read.rows.some((row) => row.gatewayRequestId === "j24"));
});

test("the default wiring reads payers from both job meters and pages events by cursor", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } = await import(
    "@/lib/openmeter/client"
  );
  const { defaultJobRequestDeps } = await import("@/lib/usage/job-events/job-request-rows");
  const meterCalls: Array<{ meter: string; groupBy: unknown }> = [];
  const listCalls: Array<Record<string, unknown>> = [];
  __testSetHostedOpenMeterClient({
    meters: {
      query: async (meter: string, query: { groupBy: unknown }) => {
        meterCalls.push({ meter, groupBy: query.groupBy });
        return { data: [{ value: meter === "livepeer_job_deliveries" ? 3 : 0.5, groupBy: { subject: VIEWER } }] };
      },
    },
    events: {
      listV2: async (params: Record<string, unknown>) => {
        listCalls.push(params);
        return {
          items: [{ event: { id: "e1", type: "livepeer.job.delivered", subject: VIEWER, time: "2026-12-07T08:27:50Z", data: { job_id: "j1" } } }],
          nextCursor: params.cursor ? null : "page-2",
        };
      },
    },
  } as never);
  const live = process.env.OPENMETER_TEST_LIVE;
  process.env.OPENMETER_TEST_LIVE = "1";
  t.after(() => {
    resetHostedOpenMeterClientForTests();
    if (live === undefined) delete process.env.OPENMETER_TEST_LIVE;
    else process.env.OPENMETER_TEST_LIVE = live;
  });

  const rows = await defaultJobRequestDeps.payerRows(RANGE);
  assert.deepEqual(meterCalls.map((call) => call.meter).toSorted(), ["livepeer_job_deliveries", "livepeer_job_wholesale_usd"]);
  assert.deepEqual(meterCalls[0]?.groupBy, ["client_id", "external_user_id", "subject"]);
  // A failed job's cost ranks no payer: only deliveries weigh.
  assert.deepEqual(rows?.map((row) => row.value), [3, 0]);

  const first = await defaultJobRequestDeps.eventsPage(VIEWER, RANGE, null);
  assert.equal(first.nextCursor, "page-2");
  assert.equal(first.events[0]?.time, "2026-12-07T08:27:50.000Z");
  const filter = JSON.parse(String(listCalls[0]?.filter));
  assert.deepEqual(filter, {
    type: { in: ["livepeer.job.delivered", "livepeer.job.cost"] },
    subject: { eq: VIEWER },
    time: { gte: RANGE.from, lte: RANGE.to },
  });
  const second = await defaultJobRequestDeps.eventsPage(VIEWER, RANGE, "page-2");
  assert.equal(listCalls[1]?.cursor, "page-2");
  assert.equal(second.nextCursor, null);
});

test("without OpenMeter the default wiring reads nothing", async () => {
  const { defaultJobRequestDeps } = await import("@/lib/usage/job-events/job-request-rows");
  assert.equal(await defaultJobRequestDeps.payerRows(RANGE), null);
  assert.deepEqual(await defaultJobRequestDeps.eventsPage(VIEWER, RANGE, null), { events: [], nextCursor: null });
});
