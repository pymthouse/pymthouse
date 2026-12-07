import test from "node:test";
import assert from "node:assert/strict";

import { CREATE_SIGNED_TICKET_EVENT_TYPE } from "./constants";
import { test as dbTest } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

import {
  aggregateManifestSessionEventStats,
  buildSubjectMatchKeys,
  coerceIngestedEvent,
  coerceIngestedEvents,
  collectAdminSubjectsFromMeterRows,
  compareSignedTicketSessions,
  eventClientId,
  eventMatchesAdminSignedTicket,
  eventMatchesClientIdFilter,
  eventMatchesUsageSubjectKeys,
  eventMatchesViewerSubjects,
  eventUsageSubject,
  enrichSessionRowWithEventStats,
  isSignedTicketSessionEnded,
  listAdminSignedTicketSessions,
  collectDeveloperSignedTicketRequestRows,
  listDeveloperSignedTicketSessions,
  collectEndUserSignedTicketRequestRows,
  listEndUserSignedTicketSessions,
  manifestMeterRowToSessionRow,
  normalizeSignedTicketEvent,
  resolveSessionBillableSecs,
  sessionEventStatsKey,
  SignedTicketEventsListError,
  signedTicketSessionSortKey,
} from "./signed-ticket-events";

function sampleEvent(overrides?: {
  subject?: string;
  type?: string;
  data?: Record<string, unknown>;
  id?: string;
  time?: string;
}) {
  return {
    event: {
      id: overrides?.id ?? "evt-1",
      type: overrides?.type ?? CREATE_SIGNED_TICKET_EVENT_TYPE,
      subject: overrides?.subject ?? "app_abc:user-123",
      time: overrides?.time ?? "2026-07-11T12:00:00.000Z",
      data: {
        client_id: "app_abc",
        external_user_id: "user-123",
        usage_subject: "user-123",
        gateway_request_id: "req-1",
        pipeline: "text-to-image",
        app: "sdxl",
        network_fee_usd_micros: "1500",
        fee_wei: "100",
        pixels: "64",
        ...(overrides?.data ?? {}),
      },
    },
    ingestedAt: "2026-07-11T12:00:01.000Z",
  };
}

test("eventUsageSubject prefers data.external_user_id", () => {
  const ev = sampleEvent({
    subject: "app_abc:other",
    data: { external_user_id: "from-data", usage_subject: "from-usage" },
  });
  assert.equal(eventUsageSubject(ev), "from-data");
});

test("eventUsageSubject falls back to subject suffix", () => {
  // clear empty strings from data by rebuilding
  const bare = {
    event: {
      id: "evt-2",
      type: CREATE_SIGNED_TICKET_EVENT_TYPE,
      subject: "app_xyz:subj-9",
      time: "2026-07-11T12:00:00.000Z",
      data: {},
    },
  };
  assert.equal(eventUsageSubject(bare), "subj-9");
  assert.equal(eventClientId(bare), "app_xyz");
});

test("eventMatchesViewerSubjects keeps only viewer subjects", () => {
  const subjects = new Set(["user-123"]);
  assert.equal(eventMatchesViewerSubjects(sampleEvent(), subjects), true);
  assert.equal(
    eventMatchesViewerSubjects(
      sampleEvent({
        subject: "app_abc:other-user",
        data: { external_user_id: "other-user", usage_subject: "other-user" },
      }),
      subjects,
    ),
    false,
  );
});

test("eventMatchesViewerSubjects matches owner wallet CE subjects", () => {
  const ownerId = "2e51154b-d296-4015-990c-02d5f16ecf1e";
  const subjects = new Set([ownerId, `owner:${ownerId}`]);
  const ownerEvent = {
    event: {
      id: "evt-owner-1",
      type: CREATE_SIGNED_TICKET_EVENT_TYPE,
      subject: `owner:${ownerId}`,
      time: "2026-07-11T12:00:00.000Z",
      data: {
        client_id: "app_abc",
        external_user_id: `owner:${ownerId}`,
        usage_subject: `owner:${ownerId}`,
        gateway_request_id: "req-owner-1",
        pipeline: "text-to-image",
        app: "sdxl",
        network_fee_usd_micros: "1500",
      },
    },
  };
  assert.equal(eventMatchesViewerSubjects(ownerEvent, subjects), true);
  assert.equal(
    eventMatchesViewerSubjects(ownerEvent, subjects, "app_abc"),
    true,
  );
  assert.equal(
    eventMatchesViewerSubjects(ownerEvent, new Set(["someone-else"])),
    false,
  );
  assert.equal(eventClientId(ownerEvent), "app_abc");
  assert.equal(eventUsageSubject(ownerEvent), `owner:${ownerId}`);
});

test("eventClientId ignores owner: CloudEvent subject prefix", () => {
  const ownerId = "uuid-owner-1";
  const bare = {
    event: {
      id: "evt-3",
      type: CREATE_SIGNED_TICKET_EVENT_TYPE,
      subject: `owner:${ownerId}`,
      time: "2026-07-11T12:00:00.000Z",
      data: {},
    },
  };
  assert.equal(eventClientId(bare), null);
  assert.equal(eventUsageSubject(bare), `owner:${ownerId}`);
});

test("eventMatchesViewerSubjects enforces clientId filter", () => {
  const subjects = new Set(["user-123"]);
  assert.equal(
    eventMatchesViewerSubjects(sampleEvent(), subjects, "app_abc"),
    true,
  );
  assert.equal(
    eventMatchesViewerSubjects(sampleEvent(), subjects, "app_other"),
    false,
  );
});

test("eventMatchesViewerSubjects enforces clientId set filter", () => {
  const subjects = new Set(["user-123"]);
  assert.equal(
    eventMatchesViewerSubjects(sampleEvent(), subjects, new Set(["app_abc", "app_other"])),
    true,
  );
  assert.equal(
    eventMatchesViewerSubjects(sampleEvent(), subjects, new Set(["app_other"])),
    false,
  );
});

test("eventMatchesViewerSubjects rejects non signed-ticket types", () => {
  assert.equal(
    eventMatchesViewerSubjects(
      sampleEvent({ type: "other.event" }),
      new Set(["user-123"]),
    ),
    false,
  );
});

test("eventMatchesAdminSignedTicket ignores viewer subjects", () => {
  const otherUser = sampleEvent({
    subject: "app_abc:other-user",
    data: { external_user_id: "other-user", usage_subject: "other-user" },
  });
  assert.equal(eventMatchesAdminSignedTicket(otherUser), true);
  assert.equal(eventMatchesAdminSignedTicket(otherUser, "app_abc"), true);
  assert.equal(eventMatchesAdminSignedTicket(otherUser, "app_other"), false);
  assert.equal(
    eventMatchesAdminSignedTicket(otherUser, new Set(["app_abc", "app_x"])),
    true,
  );
  assert.equal(
    eventMatchesAdminSignedTicket(
      sampleEvent({ type: "other.event" }),
      "app_abc",
    ),
    false,
  );
});

test("eventMatchesClientIdFilter handles null and empty sets", () => {
  assert.equal(eventMatchesClientIdFilter(sampleEvent(), null), true);
  assert.equal(eventMatchesClientIdFilter(sampleEvent(), new Set()), true);
  assert.equal(eventMatchesClientIdFilter(sampleEvent(), ""), true);
});

test("normalizeSignedTicketEvent maps CloudEvent fields", () => {
  const row = normalizeSignedTicketEvent(
    sampleEvent({
      data: {
        manifest_id: "mid-abc",
        eth_usd_price: "3456.78",
        billable_secs: 12.5,
        fee_wei: 100,
      },
    }),
    new Map([["app_abc", "Demo App"]]),
  );
  assert.ok(row);
  assert.equal(row?.appName, "Demo App");
  assert.equal(row?.clientId, "app_abc");
  assert.equal(row?.externalUserId, "user-123");
  assert.equal(row?.gatewayRequestId, "req-1");
  assert.equal(row?.pipeline, "text-to-image");
  assert.equal(row?.modelId, "sdxl");
  assert.equal(row?.networkFeeUsdMicros, "1500");
  assert.equal(row?.feeWei, "100");
  assert.equal(row?.pixels, "64");
  assert.equal(row?.manifestId, "mid-abc");
  assert.equal(row?.ethUsdPrice, "3456.78");
  assert.equal(row?.billableSecs, 12.5);
  assert.equal(row?.time, "2026-07-11T12:00:00.000Z");
});

test("normalizeSignedTicketEvent uses signer app for model attribution", () => {
  const row = normalizeSignedTicketEvent(
    sampleEvent({
      data: {
        pipeline: "live",
        app: "livepeer-example/hello-world",
        model_id: "unknown",
      },
    }),
  );
  assert.equal(row?.pipeline, "live");
  assert.equal(row?.modelId, "livepeer-example/hello-world");
});

test("normalizeSignedTicketEvent uses live-video-to-video pipeline when app is empty", () => {
  const row = normalizeSignedTicketEvent(
    sampleEvent({
      data: {
        pipeline: "live-video-to-video",
        app: "",
        model_id: "unknown",
      },
    }),
  );
  assert.equal(row?.pipeline, "live-video-to-video");
  assert.equal(row?.modelId, "live-video-to-video");
});

test("normalizeSignedTicketEvent prefers event app over unknown model_id", () => {
  const row = normalizeSignedTicketEvent(
    sampleEvent({
      data: {
        pipeline: "live-video-to-video",
        model_id: "unknown",
        app: "live-video-to-video/scope",
      },
    }),
  );
  assert.ok(row);
  assert.equal(row?.pipeline, "live-video-to-video");
  assert.equal(row?.modelId, "live-video-to-video/scope");
});

test("normalizeSignedTicketEvent keeps historical model_id when app is missing", () => {
  const row = normalizeSignedTicketEvent(
    sampleEvent({
      data: {
        pipeline: "text-to-image",
        app: "",
        model_id: "sdxl",
      },
    }),
  );
  assert.equal(row?.modelId, "sdxl");
});

test("coerceIngestedEvent accepts wrapped IngestedEvent", () => {
  const coerced = coerceIngestedEvent(sampleEvent());
  assert.ok(coerced);
  assert.equal(coerced?.event.type, CREATE_SIGNED_TICKET_EVENT_TYPE);
});

test("coerceIngestedEvent accepts flat CloudEvent", () => {
  const coerced = coerceIngestedEvent({
    id: "flat-1",
    type: CREATE_SIGNED_TICKET_EVENT_TYPE,
    subject: "app_abc:user-123",
    time: "2026-07-11T12:00:00.000Z",
    data: { client_id: "app_abc", external_user_id: "user-123" },
    ingested_at: "2026-07-11T12:00:01.000Z",
  });
  assert.ok(coerced);
  assert.equal(coerced?.event.id, "flat-1");
  assert.equal(coerced?.event.subject, "app_abc:user-123");
  assert.equal(eventUsageSubject(coerced!), "user-123");
  assert.equal(
    eventMatchesViewerSubjects(coerced!, new Set(["user-123"])),
    true,
  );
});

test("coerceIngestedEvent skips undefined and empty objects", () => {
  assert.equal(coerceIngestedEvent(undefined), null);
  assert.equal(coerceIngestedEvent(null), null);
  assert.equal(coerceIngestedEvent({}), null);
  assert.equal(coerceIngestedEvent({ ingestedAt: "2026-01-01" }), null);
});

test("coerceIngestedEvents unwraps items/data envelopes and drops junk", () => {
  const rows = coerceIngestedEvents({
    items: [
      undefined,
      sampleEvent(),
      {
        id: "flat-2",
        type: CREATE_SIGNED_TICKET_EVENT_TYPE,
        subject: "app_abc:user-123",
        data: { external_user_id: "user-123" },
      },
    ],
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.event.id, "evt-1");
  assert.equal(rows[1]?.event.id, "flat-2");
});

test("collectAdminSubjectsFromMeterRows prefers CloudEvent subject", () => {
  const subjects = collectAdminSubjectsFromMeterRows(
    [
      {
        subject: "app_story:eu-1",
        value: 10,
        groupBy: { client_id: "app_story", external_user_id: "eu-1" },
      },
      {
        subject: "owner-uuid-1",
        value: 3,
        groupBy: { client_id: "app_story", external_user_id: "owner-uuid-1" },
      },
      {
        subject: "app_other:eu-2",
        value: 99,
        groupBy: { client_id: "app_other", external_user_id: "eu-2" },
      },
    ],
    new Set(["app_story"]),
  );
  assert.ok(subjects.includes("app_story:eu-1"));
  assert.ok(subjects.includes("owner-uuid-1"));
  assert.ok(subjects.includes("eu-1"));
  assert.ok(!subjects.includes("app_other:eu-2"));
});

test("collectAdminSubjectsFromMeterRows expands external_user_id without subject", () => {
  const subjects = collectAdminSubjectsFromMeterRows(
    [
      {
        subject: null,
        value: "5",
        groupBy: {
          client_id: "app_98575870d7ae33589a3f0660",
          external_user_id: "eu-story",
        },
      },
    ],
    new Set(["app_98575870d7ae33589a3f0660"]),
  );
  assert.ok(subjects.includes("app_98575870d7ae33589a3f0660:eu-story"));
  assert.ok(subjects.includes("eu-story"));
  assert.ok(subjects.includes("owner:eu-story"));
  assert.ok(
    subjects.includes("app_98575870d7ae33589a3f0660:owner:eu-story"),
  );
});

test("aggregateManifestSessionEventStats tracks first/last and billable sum", () => {
  const stats = aggregateManifestSessionEventStats([
    sampleEvent({
      time: "2026-07-20T15:00:00.000Z",
      data: { manifest_id: "mid-1", billable_secs: 10 },
    }),
    sampleEvent({
      id: "evt-2",
      time: "2026-07-20T15:05:00.000Z",
      data: { manifest_id: "mid-1", billable_secs: "2.5" },
    }),
    sampleEvent({
      id: "evt-3",
      time: "2026-07-20T14:00:00.000Z",
      data: { manifest_id: "mid-2", billable_secs: 0 },
    }),
  ]);
  const mid1 = stats.get(sessionEventStatsKey("app_abc", "mid-1"));
  assert.ok(mid1);
  assert.equal(mid1.firstSeen, "2026-07-20T15:00:00.000Z");
  assert.equal(mid1.lastSeen, "2026-07-20T15:05:00.000Z");
  assert.equal(mid1.billableSecs, 12.5);
  const mid2 = stats.get(sessionEventStatsKey("app_abc", "mid-2"));
  assert.ok(mid2);
  assert.equal(mid2.billableSecs, 0);
});

test("aggregateManifestSessionEventStats filters to viewer subjects only", () => {
  const stats = aggregateManifestSessionEventStats(
    [
      sampleEvent({
        data: { manifest_id: "mine", billable_secs: 5 },
      }),
      sampleEvent({
        id: "evt-other",
        subject: "app_abc:other-user",
        data: {
          external_user_id: "other-user",
          usage_subject: "other-user",
          manifest_id: "theirs",
          billable_secs: 99,
        },
      }),
    ],
    { externalUserIds: new Set(["user-123", "alt-subject"]) },
  );
  assert.ok(stats.get(sessionEventStatsKey("app_abc", "mine")));
  assert.equal(stats.get(sessionEventStatsKey("app_abc", "theirs")), undefined);
});

test("aggregateManifestSessionEventStats empty subject set matches nothing", () => {
  const stats = aggregateManifestSessionEventStats(
    [sampleEvent({ data: { manifest_id: "mid-1", billable_secs: 5 } })],
    { externalUserIds: new Set() },
  );
  assert.equal(stats.size, 0);
});

test("resolveSessionBillableSecs falls back to events then wall clock", () => {
  assert.equal(resolveSessionBillableSecs("42.5", 0), "42.5");
  assert.equal(resolveSessionBillableSecs("0", 12.5), "12.5");
  assert.equal(
    resolveSessionBillableSecs(
      "0",
      0,
      "2026-07-20T15:00:00.000Z",
      "2026-07-20T15:01:30.000Z",
    ),
    "90",
  );
});

test("compareSignedTicketSessions orders open by start and ended by end", () => {
  const now = Date.parse("2026-07-20T16:00:00.000Z");
  const openRecent = {
    manifestId: "open-new",
    clientId: "app_a",
    pipeline: "p",
    modelId: "m",
    networkFeeUsdMicros: "1",
    networkFeeUsdExact: "1",
    feeWei: "1",
    billableSecs: "10",
    startedAt: "2026-07-20T15:55:00.000Z",
    endedAt: "2026-07-20T15:58:00.000Z",
  };
  const endedLater = {
    ...openRecent,
    manifestId: "ended-late",
    startedAt: "2026-07-20T14:00:00.000Z",
    endedAt: "2026-07-20T15:30:00.000Z",
  };
  const endedEarlier = {
    ...openRecent,
    manifestId: "ended-early",
    startedAt: "2026-07-20T13:00:00.000Z",
    endedAt: "2026-07-20T14:00:00.000Z",
  };
  const sorted = [endedEarlier, endedLater, openRecent].sort((a, b) =>
    compareSignedTicketSessions(a, b, now),
  );
  assert.deepEqual(
    sorted.map((s) => s.manifestId),
    ["open-new", "ended-late", "ended-early"],
  );
});

test("isSignedTicketSessionEnded uses idle window and missing timestamps", () => {
  const now = Date.parse("2026-07-20T16:00:00.000Z");
  assert.equal(isSignedTicketSessionEnded({}, now), true);
  assert.equal(
    isSignedTicketSessionEnded({ endedAt: "not-a-date" }, now),
    true,
  );
  assert.equal(
    isSignedTicketSessionEnded(
      { endedAt: "2026-07-20T15:54:00.000Z" },
      now,
    ),
    true,
  );
  assert.equal(
    isSignedTicketSessionEnded(
      { endedAt: "2026-07-20T15:59:00.000Z" },
      now,
    ),
    false,
  );
  assert.equal(
    isSignedTicketSessionEnded(
      { startedAt: "2026-07-20T15:58:00.000Z" },
      now,
    ),
    false,
  );
});

test("signedTicketSessionSortKey prefers start for open and end for ended", () => {
  const now = Date.parse("2026-07-20T16:00:00.000Z");
  assert.equal(
    signedTicketSessionSortKey(
      {
        manifestId: "open",
        startedAt: "2026-07-20T15:58:00.000Z",
        endedAt: "2026-07-20T15:59:00.000Z",
      },
      now,
    ),
    "2026-07-20T15:58:00.000Z",
  );
  assert.equal(
    signedTicketSessionSortKey(
      {
        manifestId: "ended",
        startedAt: "2026-07-20T14:00:00.000Z",
        endedAt: "2026-07-20T15:00:00.000Z",
      },
      now,
    ),
    "2026-07-20T15:00:00.000Z",
  );
});

test("resolveSessionBillableSecs handles blank meter and fractional event sum", () => {
  assert.equal(resolveSessionBillableSecs("  ", 0), "0");
  assert.equal(resolveSessionBillableSecs("0", 0, "bad", "also-bad"), "0");
  assert.equal(resolveSessionBillableSecs("0", 1.25), "1.25");
});

test("listAdminSignedTicketSessions returns stub meter rows without network", async (t) => {
  const {
    __testSetOpenMeterManifestRows,
    __testClearOpenMeterManifestRows,
  } = await import("./usage-read");
  __testSetOpenMeterManifestRows("app_abc", [
    {
      manifestId: "mid-1",
      networkFeeUsdMicros: "100",
      networkFeeUsdExact: "100",
      feeWei: "500",
      billableSecs: "12.5",
      pipeline: "byoc",
      modelId: "m1",
    },
  ]);
  t.after(() => __testClearOpenMeterManifestRows("app_abc"));
  const result = await listAdminSignedTicketSessions({
    clientIds: ["app_abc"],
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.openMeterConfigured, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.manifestId, "mid-1");
  assert.equal(result.items[0]?.feeWei, "500");
  assert.equal(result.items[0]?.billableSecs, "12.5");
  assert.equal(result.nextCursor, null);
});

test("listAdminSignedTicketSessions labels platform default as Livepeer Direct", async (t) => {
  const { randomUUID } = await import("node:crypto");
  const {
    cleanupTestApp,
    seedDeveloperAppWithClient,
  } = await import("@/test-utils/fixtures");
  const { withTemporaryPlatformDefault } = await import(
    "@/test-utils/platform-default-lock"
  );
  const { PLATFORM_DEFAULT_USAGE_DISPLAY_NAME } = await import(
    "@/lib/platform-default-labels"
  );
  const { __testSetOpenMeterManifestRows, __testClearOpenMeterManifestRows } =
    await import("./usage-read");

  const defaultApp = await seedDeveloperAppWithClient({
    name: `Default ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(defaultApp);
  });

  await withTemporaryPlatformDefault(defaultApp.clientId, async () => {
    __testSetOpenMeterManifestRows(defaultApp.clientId, [
      {
        manifestId: "mid-default",
        networkFeeUsdMicros: "10",
        networkFeeUsdExact: "10",
        feeWei: "1",
        billableSecs: "1",
        pipeline: "llm",
        modelId: "m",
      },
    ]);
    t.after(() => __testClearOpenMeterManifestRows(defaultApp.clientId));

    const result = await listAdminSignedTicketSessions({
      clientIds: [defaultApp.clientId],
      from: "2026-07-01T00:00:00.000Z",
      to: "2026-08-01T00:00:00.000Z",
    });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.appName, PLATFORM_DEFAULT_USAGE_DISPLAY_NAME);
  });
});

test("listAdminSignedTicketSessions returns empty when OpenMeter unset", async () => {
  const previous = process.env.OPENMETER_URL;
  delete process.env.OPENMETER_URL;
  try {
    const result = await listAdminSignedTicketSessions({
      clientIds: ["app_abc"],
    });
    assert.deepEqual(result, {
      items: [],
      nextCursor: null,
      openMeterConfigured: false,
    });
  } finally {
    if (previous == null) {
      delete process.env.OPENMETER_URL;
    } else {
      process.env.OPENMETER_URL = previous;
    }
  }
});

test("listEndUserSignedTicketSessions scopes to client stub rows", async (t) => {
  const {
    __testSetOpenMeterManifestRows,
    __testClearOpenMeterManifestRows,
  } = await import("./usage-read");
  __testSetOpenMeterManifestRows("app_eu", [
    {
      manifestId: "eu-mid",
      networkFeeUsdMicros: "50",
      networkFeeUsdExact: "50.5",
      feeWei: "10",
      billableSecs: "3",
      pipeline: "p",
      modelId: "m",
    },
  ]);
  t.after(() => __testClearOpenMeterManifestRows("app_eu"));
  const result = await listEndUserSignedTicketSessions({
    externalUserId: "eu-1",
    clientId: "app_eu",
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.openMeterConfigured, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.manifestId, "eu-mid");
});

test("listAdminSignedTicketSessions without clientIds stays empty offline", async () => {
  const result = await listAdminSignedTicketSessions({
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.openMeterConfigured, true);
  assert.deepEqual(result.items, []);
});

test("manifestMeterRowToSessionRow maps meter fields and defaults", () => {
  const row = manifestMeterRowToSessionRow(
    {
      manifestId: "mid",
      networkFeeUsdMicros: "10",
      networkFeeUsdExact: "10.5",
      feeWei: "99",
      billableSecs: "1.5",
    },
    "app_x",
    "Demo App",
  );
  assert.equal(row.clientId, "app_x");
  assert.equal(row.appName, "Demo App");
  assert.equal(row.pipeline, "unknown");
  assert.equal(row.modelId, "unknown");
  assert.equal(row.feeWei, "99");
});

test("buildSubjectMatchKeys expands owner and normalized forms", () => {
  assert.equal(buildSubjectMatchKeys(null), null);
  assert.equal(buildSubjectMatchKeys(undefined), null);
  assert.equal(buildSubjectMatchKeys([])?.size, 0);
  const keys = buildSubjectMatchKeys(["owner:abc", " eu_9 "]);
  assert.ok(keys);
  assert.equal(keys.has("abc"), true);
  assert.equal(keys.has("owner:abc"), true);
  assert.equal(keys.has("eu_9"), true);
  assert.equal(keys.has("owner:eu_9"), true);
});

test("eventMatchesUsageSubjectKeys gates on the event actor", () => {
  const ev = sampleEvent();
  assert.equal(eventMatchesUsageSubjectKeys(ev, null), true);
  assert.equal(eventMatchesUsageSubjectKeys(ev, new Set()), false);
  assert.equal(
    eventMatchesUsageSubjectKeys(ev, buildSubjectMatchKeys(["user-123"])),
    true,
  );
  assert.equal(
    eventMatchesUsageSubjectKeys(ev, buildSubjectMatchKeys(["eu_other"])),
    false,
  );
});

/** OpenMeter double: meter discovery plus per-subject event listing. */
function fakeOpenMeterClient(
  eventsBySubject: Record<string, ReturnType<typeof sampleEvent>[]>,
  meterRows: {
    subject?: string | null;
    value: number;
    groupBy: Record<string, string>;
  }[],
  options?: {
    listThrows?: boolean;
    listV2Throws?: boolean;
    listV2BySubject?: Record<string, ReturnType<typeof sampleEvent>[]>;
    onListV2?: (args: {
      filter?: string;
      from?: string;
      to?: string;
    }) => void;
  },
) {
  return {
    meters: {
      query: async () => ({ data: meterRows }),
    },
    events: {
      list: async ({ subject }: { subject?: string }) => {
        if (options?.listThrows) {
          throw new Error("events.list unavailable");
        }
        return eventsBySubject[subject ?? ""] ?? [];
      },
      listV2: async (args?: {
        filter?: string;
        from?: string;
        to?: string;
      }) => {
        options?.onListV2?.(args ?? {});
        if (options?.listV2Throws) {
          throw new Error("events.listV2 unavailable");
        }
        const filter = args?.filter ?? "";
        const bySubject = options?.listV2BySubject ?? {};
        for (const [subject, items] of Object.entries(bySubject)) {
          if (filter.includes(subject)) {
            return { items };
          }
        }
        return { items: [] };
      },
    },
  };
}

test("collectDeveloperSignedTicketRequestRows shows every identity on managed apps", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  const tenantEvent = sampleEvent({
    id: "evt-tenant",
    subject: "app_abc:eu_tenant",
    data: {
      client_id: "app_abc",
      external_user_id: "eu_tenant",
      usage_subject: "eu_tenant",
      gateway_request_id: "req-tenant",
    },
  });
  const otherEvent = sampleEvent({
    id: "evt-other",
    subject: "app_abc:eu_other",
    data: {
      client_id: "app_abc",
      external_user_id: "eu_other",
      usage_subject: "eu_other",
      gateway_request_id: "req-other",
    },
  });
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient(
      {
        "app_abc:eu_tenant": [tenantEvent],
        "app_abc:eu_other": [otherEvent],
      },
      [
        {
          subject: "app_abc:eu_tenant",
          value: 2,
          groupBy: { client_id: "app_abc", external_user_id: "eu_tenant" },
        },
        {
          subject: "app_abc:eu_other",
          value: 1,
          groupBy: { client_id: "app_abc", external_user_id: "eu_other" },
        },
      ],
    ) as never,
  );
  t.after(() => resetHostedOpenMeterClientForTests());

  const all = await collectDeveloperSignedTicketRequestRows({
    // The viewer owns app_abc but is neither of these identities.
    userId: "00000000-0000-0000-0000-000000000000",
    managedClientIds: ["app_abc"],
    memberClientIds: [],
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.deepEqual(
    all.rows.map((row) => row.externalUserId).sort(),
    ["eu_other", "eu_tenant"],
  );

  const filtered = await collectDeveloperSignedTicketRequestRows({
    userId: "00000000-0000-0000-0000-000000000000",
    managedClientIds: ["app_abc"],
    memberClientIds: [],
    externalUserIds: ["eu_other"],
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.deepEqual(
    filtered.rows.map((row) => row.gatewayRequestId),
    ["req-other"],
  );
});

test("collectDeveloperSignedTicketRequestRows stays empty without authorized apps", async () => {
  const result = await collectDeveloperSignedTicketRequestRows({
    userId: "00000000-0000-0000-0000-000000000000",
    managedClientIds: [],
    memberClientIds: [],
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.deepEqual(result.rows, []);
});

test("listDeveloperSignedTicketSessions reads managed apps app-wide", async (t) => {
  const {
    __testSetOpenMeterManifestRows,
    __testClearOpenMeterManifestRows,
  } = await import("./usage-read");
  __testSetOpenMeterManifestRows("app_managed", [
    {
      manifestId: "managed-mid",
      networkFeeUsdMicros: "200",
      networkFeeUsdExact: "200",
      feeWei: "20",
      billableSecs: "4",
      pipeline: "live-video-to-video",
      modelId: "streamdiffusion",
    },
  ]);
  t.after(() => __testClearOpenMeterManifestRows("app_managed"));

  const result = await listDeveloperSignedTicketSessions({
    userId: "00000000-0000-0000-0000-000000000000",
    managedClientIds: ["app_managed"],
    memberClientIds: [],
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.openMeterConfigured, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.manifestId, "managed-mid");
});

test("enrichSessionRowWithEventStats attaches times and resolves duration", () => {
  const base = manifestMeterRowToSessionRow(
    {
      manifestId: "mid-1",
      networkFeeUsdMicros: "1",
      networkFeeUsdExact: "1",
      feeWei: "1",
      billableSecs: "0",
      pipeline: "byoc",
      modelId: "m",
    },
    "app_abc",
  );
  const stats = new Map([
    [
      sessionEventStatsKey("app_abc", "mid-1"),
      {
        firstSeen: "2026-07-20T15:00:00.000Z",
        lastSeen: "2026-07-20T15:01:00.000Z",
        billableSecs: 12.5,
      },
    ],
  ]);
  const enriched = enrichSessionRowWithEventStats(base, stats);
  assert.equal(enriched.startedAt, "2026-07-20T15:00:00.000Z");
  assert.equal(enriched.endedAt, "2026-07-20T15:01:00.000Z");
  assert.equal(enriched.billableSecs, "12.5");
});

test("enrichSessionRowWithEventStats overlays app when meter model_id is unknown", () => {
  const base = manifestMeterRowToSessionRow(
    {
      manifestId: "mid-1",
      networkFeeUsdMicros: "1",
      networkFeeUsdExact: "1",
      feeWei: "1",
      billableSecs: "0",
      pipeline: "live-video-to-video",
      modelId: "unknown",
    },
    "app_abc",
  );
  const stats = new Map([
    [
      sessionEventStatsKey("app_abc", "mid-1"),
      {
        firstSeen: "2026-07-20T15:00:00.000Z",
        lastSeen: "2026-07-20T15:01:00.000Z",
        billableSecs: 12.5,
        pipeline: "live-video-to-video",
        app: "live-video-to-video/scope",
      },
    ],
  ]);
  const enriched = enrichSessionRowWithEventStats(base, stats);
  assert.equal(enriched.modelId, "live-video-to-video/scope");
});

test("enrichSessionRowWithEventStats uses live-video-to-video pipeline when app is empty", () => {
  const base = manifestMeterRowToSessionRow(
    {
      manifestId: "mid-1",
      networkFeeUsdMicros: "1",
      networkFeeUsdExact: "1",
      feeWei: "1",
      billableSecs: "0",
      pipeline: "live-video-to-video",
      modelId: "unknown",
    },
    "app_abc",
  );
  const stats = new Map([
    [
      sessionEventStatsKey("app_abc", "mid-1"),
      {
        firstSeen: "2026-07-20T15:00:00.000Z",
        lastSeen: "2026-07-20T15:01:00.000Z",
        billableSecs: 12.5,
        pipeline: "live-video-to-video",
      },
    ],
  ]);
  const enriched = enrichSessionRowWithEventStats(base, stats);
  assert.equal(enriched.modelId, "live-video-to-video");
});

test("collectDeveloperSignedTicketRequestRows falls through empty list to listV2 with from/to", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  const ticket = sampleEvent({
    id: "evt-v2",
    subject: "app_abc:eu_tenant",
    data: {
      client_id: "app_abc",
      external_user_id: "eu_tenant",
      usage_subject: "eu_tenant",
      gateway_request_id: "req-v2",
    },
  });
  const listV2Calls: Array<{ filter?: string; from?: string; to?: string }> = [];
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient(
      {},
      [
        {
          subject: "app_abc:eu_tenant",
          value: 1,
          groupBy: { client_id: "app_abc", external_user_id: "eu_tenant" },
        },
      ],
      {
        listThrows: true,
        listV2BySubject: { "app_abc:eu_tenant": [ticket] },
        onListV2: (args) => listV2Calls.push(args),
      },
    ) as never,
  );
  t.after(() => resetHostedOpenMeterClientForTests());

  const from = "2026-07-01T00:00:00.000Z";
  const to = "2026-08-01T00:00:00.000Z";
  const result = await collectDeveloperSignedTicketRequestRows({
    userId: "00000000-0000-0000-0000-000000000000",
    managedClientIds: ["app_abc"],
    memberClientIds: [],
    from,
    to,
  });
  assert.deepEqual(
    result.rows.map((row) => row.gatewayRequestId),
    ["req-v2"],
  );
  assert.ok(listV2Calls.length > 0);
  assert.ok(listV2Calls.some((call) => call.from === from && call.to === to));
  assert.ok(
    listV2Calls.some(
      (call) =>
        typeof call.filter === "string" &&
        call.filter.includes(from) &&
        call.filter.includes(to),
    ),
  );
});

test("collectDeveloperSignedTicketRequestRows throws when every event fetch fails", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient(
      {},
      [
        {
          subject: "app_abc:eu_tenant",
          value: 1,
          groupBy: { client_id: "app_abc", external_user_id: "eu_tenant" },
        },
      ],
      { listThrows: true, listV2Throws: true },
    ) as never,
  );
  t.after(() => resetHostedOpenMeterClientForTests());

  await assert.rejects(
    () =>
      collectDeveloperSignedTicketRequestRows({
        userId: "00000000-0000-0000-0000-000000000000",
        managedClientIds: ["app_abc"],
        memberClientIds: [],
        from: "2026-07-01T00:00:00.000Z",
        to: "2026-08-01T00:00:00.000Z",
      }),
    (err: unknown) => err instanceof SignedTicketEventsListError,
  );
});

dbTest("collectDeveloperSignedTicketRequestRows finds owner-rollup tickets by payer subject", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  const app = await seedDeveloperAppWithClient({ name: "rollup-requests" });
  t.after(async () => {
    resetHostedOpenMeterClientForTests();
    await cleanupTestApp(app);
  });

  const ticket = sampleEvent({
    id: "evt-schnell",
    subject: app.userId,
    time: "2026-09-09T15:00:00.000Z",
    data: {
      client_id: app.clientId,
      external_user_id: "eu_51fba6419832421c9a56f6bee25cc68b",
      usage_subject: app.userId,
      gateway_request_id: "job_fd7d4bec9c3643cc",
      pipeline: "fixed",
      app: "livepeer-example/fal-flux-schnell",
      network_fee_usd_micros: "3000",
    },
  });
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient(
      { [app.userId]: [ticket] },
      [
        {
          subject: null,
          value: 1,
          groupBy: {
            client_id: app.clientId,
            external_user_id: "eu_51fba6419832421c9a56f6bee25cc68b",
          },
        },
      ],
    ) as never,
  );

  const result = await collectDeveloperSignedTicketRequestRows({
    userId: app.userId,
    managedClientIds: [app.clientId],
    memberClientIds: [],
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-30T23:59:59.999Z",
  });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.gatewayRequestId, "job_fd7d4bec9c3643cc");
  assert.equal(result.rows[0]?.pipeline, "fixed");
  assert.equal(result.rows[0]?.modelId, "livepeer-example/fal-flux-schnell");
  assert.equal(
    result.rows[0]?.externalUserId,
    "eu_51fba6419832421c9a56f6bee25cc68b",
  );
});

dbTest("collectEndUserSignedTicketRequestRows keeps the actor on owner-rollup tickets", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  const app = await seedDeveloperAppWithClient({ name: "rollup-end-user" });
  t.after(async () => {
    resetHostedOpenMeterClientForTests();
    await cleanupTestApp(app);
  });

  const keep = sampleEvent({
    id: "evt-keep",
    subject: app.userId,
    data: {
      client_id: app.clientId,
      external_user_id: "eu_keep",
      usage_subject: app.userId,
      gateway_request_id: "req-keep",
      pipeline: "fixed",
      app: "livepeer-example/fal-flux-schnell",
    },
  });
  const other = sampleEvent({
    id: "evt-other",
    subject: app.userId,
    data: {
      client_id: app.clientId,
      external_user_id: "eu_other",
      usage_subject: app.userId,
      gateway_request_id: "req-other",
      pipeline: "live",
      app: "comfystream",
    },
  });
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient({ [app.userId]: [keep, other] }, []) as never,
  );

  const result = await collectEndUserSignedTicketRequestRows({
    externalUserId: "eu_keep",
    clientId: app.clientId,
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-30T23:59:59.999Z",
  });
  assert.deepEqual(
    result.rows.map((row) => row.gatewayRequestId),
    ["req-keep"],
  );
  assert.equal(result.rows[0]?.pipeline, "fixed");
});

test("the signed-ticket reader lists requests for an admin, a developer and one payer", async (t) => {
  const { __testSetHostedOpenMeterClient, resetHostedOpenMeterClientForTests } =
    await import("./client");
  const { signedTicketUsageReader } = await import("@/lib/usage/readers/signed-ticket-usage-reader");
  const tenantEvent = sampleEvent({
    id: "evt-tenant",
    subject: "app_abc:eu_tenant",
    data: {
      client_id: "app_abc",
      external_user_id: "eu_tenant",
      usage_subject: "eu_tenant",
      gateway_request_id: "req-tenant",
    },
  });
  const otherEvent = sampleEvent({
    id: "evt-other",
    subject: "app_abc:eu_other",
    data: {
      client_id: "app_abc",
      external_user_id: "eu_other",
      usage_subject: "eu_other",
      gateway_request_id: "req-other",
    },
  });
  __testSetHostedOpenMeterClient(
    fakeOpenMeterClient(
      { "app_abc:eu_tenant": [tenantEvent], "app_abc:eu_other": [otherEvent], eu_tenant: [tenantEvent] },
      [
        { subject: "app_abc:eu_tenant", value: 2, groupBy: { client_id: "app_abc", external_user_id: "eu_tenant" } },
        { subject: "app_abc:eu_other", value: 1, groupBy: { client_id: "app_abc", external_user_id: "eu_other" } },
      ],
    ) as never,
  );
  t.after(() => resetHostedOpenMeterClientForTests());
  const range = { from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" };
  // Subject fan-out can return a request twice; the shared pager keeps it once.
  const ids = (read: { rows: { gatewayRequestId: string }[] }) =>
    [...new Set(read.rows.map((row) => row.gatewayRequestId))].toSorted();

  const admin = await signedTicketUsageReader.requestRows(
    { kind: "admin", clientIds: ["app_abc"], externalUserIds: ["eu_other"] },
    range,
  );
  assert.deepEqual(ids(admin), ["req-other"]);
  assert.equal(admin.complete, true);

  const developer = await signedTicketUsageReader.requestRows(
    {
      kind: "developer",
      userId: "00000000-0000-0000-0000-000000000000",
      managedClientIds: ["app_abc"],
      memberClientIds: [],
      externalUserIds: null,
    },
    range,
  );
  assert.deepEqual(ids(developer), ["req-other", "req-tenant"]);

  const payer = await signedTicketUsageReader.requestRows(
    { kind: "end_user", clientId: "app_abc", externalUserId: "eu_tenant" },
    range,
  );
  assert.deepEqual(ids(payer), ["req-tenant"]);
});
