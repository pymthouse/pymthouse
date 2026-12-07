import assert from "node:assert/strict";
import test from "node:test";

import { listUsageRequests, type RequestLogDeps } from "@/lib/usage/request-log/list-usage-requests";
import type { UsageRequestRow } from "@/lib/usage/request-log/request-row";
import type { RequestLogRange, RequestLogScope, RequestRowsRead } from "@/lib/usage/request-log/request-scope";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

const RANGE = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z" };

function row(id: string, time: string): UsageRequestRow {
  return {
    time,
    clientId: "app_1",
    externalUserId: "user-1",
    gatewayRequestId: id,
    pipeline: "llm",
    modelId: "m",
    networkFeeUsdMicros: "1",
    eventId: `evt-${id}`,
  };
}

function fakeReader(read: RequestRowsRead) {
  const asked: Array<{ scope: RequestLogScope; range: RequestLogRange }> = [];
  const reader: UsageReader = {
    appUsage: async () => ({ kind: "not_configured" }),
    identityTotals: async () => [],
    dashboardUsage: async () => null,
    requestRows: async (scope, range) => {
      asked.push({ scope, range });
      return read;
    },
  };
  return { reader, asked };
}

function depsFor(tickets: UsageReader, jobs: UsageReader, jobApps: readonly string[]): RequestLogDeps {
  return {
    readerForApp: async (clientId) => (jobApps.includes(clientId) ? jobs : tickets),
    readers: [tickets, jobs],
    configured: () => true,
  };
}

test("a developer's apps are read by their own sources, and the rows paged as one log", async () => {
  const tickets = fakeReader({ rows: [row("t1", "2026-12-07T08:00:00.000Z")], configured: true, complete: true });
  const jobs = fakeReader({
    rows: [row("j1", "2026-12-07T09:00:00.000Z"), row("j2", "2026-12-07T07:00:00.000Z")],
    configured: true,
    complete: true,
  });
  const page = await listUsageRequests(
    {
      kind: "developer",
      userId: "viewer",
      managedClientIds: ["app_video", "app_chat"],
      memberClientIds: ["app_default"],
      externalUserIds: null,
    },
    RANGE,
    depsFor(tickets.reader, jobs.reader, ["app_chat", "app_default"]),
  );

  assert.deepEqual(page.items.map((item) => item.gatewayRequestId), ["j1", "t1", "j2"]);
  assert.equal(page.openMeterConfigured, true);
  assert.deepEqual(tickets.asked[0]?.scope, {
    kind: "developer",
    userId: "viewer",
    managedClientIds: ["app_video"],
    memberClientIds: [],
    externalUserIds: null,
  });
  assert.deepEqual(jobs.asked[0]?.scope, {
    kind: "developer",
    userId: "viewer",
    managedClientIds: ["app_chat"],
    memberClientIds: ["app_default"],
    externalUserIds: null,
  });
  assert.deepEqual(jobs.asked[0]?.range, RANGE);
});

test("an admin's log of every app asks every source", async () => {
  const tickets = fakeReader({ rows: [], configured: true, complete: true });
  const jobs = fakeReader({ rows: [row("j1", "2026-12-07T09:00:00.000Z")], configured: true, complete: true });
  const page = await listUsageRequests(
    { kind: "admin", clientIds: null, externalUserIds: null },
    RANGE,
    depsFor(tickets.reader, jobs.reader, []),
  );
  assert.equal(tickets.asked.length, 1);
  assert.equal(jobs.asked.length, 1);
  assert.deepEqual(page.items.map((item) => item.gatewayRequestId), ["j1"]);
});

test("one payer's log is read by their app's source alone", async () => {
  const tickets = fakeReader({ rows: [], configured: true, complete: true });
  const jobs = fakeReader({ rows: [row("j1", "2026-12-07T09:00:00.000Z")], configured: true, complete: true });
  await listUsageRequests(
    { kind: "end_user", clientId: "app_chat", externalUserId: "user-1" },
    { ...RANGE, gatewayRequestIds: ["j1"] },
    depsFor(tickets.reader, jobs.reader, ["app_chat"]),
  );
  assert.equal(tickets.asked.length, 0);
  assert.equal(jobs.asked.length, 1);
});

test("a developer with no apps gets an empty log, configured as the platform is", async () => {
  const tickets = fakeReader({ rows: [], configured: true, complete: true });
  const jobs = fakeReader({ rows: [], configured: true, complete: true });
  const page = await listUsageRequests(
    { kind: "developer", userId: "viewer", managedClientIds: [], memberClientIds: [], externalUserIds: null },
    {},
    { ...depsFor(tickets.reader, jobs.reader, []), configured: () => false },
  );
  assert.deepEqual(page, { items: [], nextCursor: null, openMeterConfigured: false, complete: true });
  assert.equal(tickets.asked.length + jobs.asked.length, 0);
});

test("a log is incomplete when any source stopped short", async () => {
  const tickets = fakeReader({ rows: [], configured: true, complete: true });
  const jobs = fakeReader({ rows: [row("j1", "2026-12-07T09:00:00.000Z")], configured: true, complete: false });
  const page = await listUsageRequests(
    { kind: "admin", clientIds: null, externalUserIds: null },
    RANGE,
    depsFor(tickets.reader, jobs.reader, []),
  );
  assert.equal(page.complete, false);
  assert.equal(page.items.length, 1);
});
