import assert from "node:assert/strict";
import test from "node:test";

import {
  clampRequestPageLimit,
  decodeOffsetCursor,
  encodeOffsetCursor,
  pageRequestRows,
} from "@/lib/usage/request-log/page-request-rows";
import type { UsageRequestRow } from "@/lib/usage/request-log/request-row";

function row(id: string, time: string, overrides: Partial<UsageRequestRow> = {}): UsageRequestRow {
  return {
    time,
    clientId: "app_1",
    externalUserId: "user-1",
    gatewayRequestId: id,
    pipeline: "llm",
    modelId: "m",
    networkFeeUsdMicros: "1",
    eventId: `evt-${id}`,
    ...overrides,
  };
}

test("rows from every source are paged newest first, each request once", () => {
  const rows = [
    row("a", "2026-12-07T08:00:00.000Z"),
    row("c", "2026-12-07T10:00:00.000Z"),
    row("b", "2026-12-07T09:00:00.000Z"),
    row("c", "2026-12-07T10:00:00.000Z"),
  ];
  const first = pageRequestRows(rows, { limit: 2 });
  assert.deepEqual(first.items.map((item) => item.gatewayRequestId), ["c", "b"]);
  assert.ok(first.nextCursor);

  const second = pageRequestRows(rows, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((item) => item.gatewayRequestId), ["a"]);
  assert.equal(second.nextCursor, null);
});

test("a lookup by request id starts at the first row, whatever the cursor", () => {
  const rows = [row("a", "2026-12-07T08:00:00.000Z"), row("b", "2026-12-07T09:00:00.000Z")];
  const page = pageRequestRows(rows, {
    cursor: encodeOffsetCursor({ offset: 5 }),
    filters: { gatewayRequestIds: new Set(["a"]) },
  });
  assert.deepEqual(page.items.map((item) => item.gatewayRequestId), ["a"]);
});

test("a session filter keeps that session's requests, and a request without one is `unknown`", () => {
  const rows = [
    row("a", "2026-12-07T08:00:00.000Z", { manifestId: "mid-1" }),
    row("b", "2026-12-07T09:00:00.000Z"),
  ];
  assert.deepEqual(
    pageRequestRows(rows, { filters: { manifestId: "mid-1" } }).items.map((item) => item.gatewayRequestId),
    ["a"],
  );
  assert.deepEqual(
    pageRequestRows(rows, { filters: { manifestId: "unknown" } }).items.map((item) => item.gatewayRequestId),
    ["b"],
  );
});

test("page sizes are clamped and a malformed cursor reads as the start", () => {
  assert.equal(clampRequestPageLimit(), 25);
  assert.equal(clampRequestPageLimit(0), 1);
  assert.equal(clampRequestPageLimit(500), 50);
  assert.equal(decodeOffsetCursor("not-a-cursor"), 0);
  assert.equal(decodeOffsetCursor(encodeOffsetCursor({ offset: 7 })), 7);
});
