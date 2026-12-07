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
  options: { pageSize?: number; viewerIdentities?: string[] } = {},
) {
  const listed: string[] = [];
  const pageSize = options.pageSize ?? 100;
  const deps: JobRequestDeps = {
    payerRows: async () => rows,
    eventsPage: async (subject, _range, cursor) => {
      listed.push(subject);
      const all = eventsBySubject[subject] ?? [];
      const start = cursor ? Number(cursor) : 0;
      const next = start + pageSize;
      return { events: all.slice(start, next), nextCursor: next < all.length ? String(next) : null };
    },
    appNames: async (clientIds) => new Map(clientIds.map((id) => [id, `name-${id}`])),
    viewerIdentities: async () => new Set(options.viewerIdentities ?? [VIEWER]),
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
    { rows: [], configured: false },
  );
});
