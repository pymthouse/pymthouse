import test from "node:test";
import assert from "node:assert/strict";
import type { OpenMeter } from "@openmeter/sdk";

import { buildOpenMeterCustomerKey, parseOpenMeterCustomerKey } from "./customer-key";
import { buildBillingProfileSupplier } from "./billing-profiles";
import {
  ensureOpenMeterCustomer,
  ensureOwnerCustomerWireSubjects,
  resetEnsuredCustomerCacheForTests,
} from "./customers";
import { listOwnerWalletInvoices, listTenantInvoices } from "./invoices";
import { mapPymthousePlanToOpenMeterCreate } from "./plans-sync";
import {
  isMintUserSignerTokenRequest,
  SIGN_MINT_USER_TOKEN_SCOPE,
} from "@/lib/oidc/mint-user-signer-token";
import { buildOpenMeterUsageResponse } from "@/lib/usage/query-openmeter";
import {
  aggregateDailyRequestCounts,
  aggregateDailyPipelineModelRows,
  aggregateManifestRows,
  aggregatePipelineModelRows,
  aggregateUserPipelineModelRows,
  buildMeterQuery,
  dateKeyFromMeterWindow,
  meterRowValueToMillis,
  millisToSecsString,
  queryOpenMeterUsageByManifest,
  readTestManifestStub,
  __testSetOpenMeterManifestRows,
} from "@/lib/openmeter/usage-read";
import {
  isOpenMeterSubscriptionActive,
  verifyOpenMeterSubscriptionId,
} from "@/lib/openmeter/subscription-read";
import { resolveNetworkFeeMeterSlug } from "@/lib/openmeter/client-factory";
import {
  BILLABLE_SECS_METER,
  FEE_WEI_METER,
  NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
  NETWORK_FEE_USD_MICROS_METER,
} from "@/lib/openmeter/constants";
import { OPENMETER_METER_DEFINITIONS, parseSafeWeiNumber } from "@/lib/openmeter/entitlements";

function openMeterTestClient(mock: object): OpenMeter {
  return mock as OpenMeter;
}

function rateCardsFromPlanPhase(phase: {
  rateCards?: Array<Record<string, unknown>>;
  rate_cards?: Array<Record<string, unknown>>;
}): Array<Record<string, unknown>> {
  return phase.rateCards ?? phase.rate_cards ?? [];
}

test("buildOpenMeterCustomerKey encodes client and user", () => {
  const key = buildOpenMeterCustomerKey("app_abc", "user-123");
  assert.equal(key, "app_abc:user-123");
  const parsed = parseOpenMeterCustomerKey(key);
  assert.deepEqual(parsed, { clientId: "app_abc", externalUserId: "user-123" });
});

test("parseOpenMeterCustomerKey rejects malformed keys", () => {
  assert.equal(parseOpenMeterCustomerKey("no-colon"), null);
});

test("buildBillingProfileSupplier includes required country on address", () => {
  process.env.OPENMETER_BILLING_SUPPLIER_COUNTRY = "de";
  const supplier = buildBillingProfileSupplier("Acme Corp");
  assert.equal(supplier.name, "Acme Corp");
  assert.equal(supplier.addresses[0]?.country, "DE");
  delete process.env.OPENMETER_BILLING_SUPPLIER_COUNTRY;
});

test("owner customer key helpers use bare user id", async () => {
  const {
    buildOwnerCustomerKey,
    buildOwnerWireSubject,
    buildEndUserCustomerKey,
    buildSandboxEndUserCustomerKey,
    isOwnerCustomerKey,
    isEndUserCustomerKey,
    isOwnerWireSubject,
    isSandboxEndUserCustomerKey,
    parseOwnerCustomerKey,
    parseEndUserCustomerKey,
    isEndUserRowId,
    parseCustomerKey,
    normalizePlatformUserId,
    buildOwnerMeterSubjects,
  } = await import("./customer-key");
  assert.equal(buildOwnerCustomerKey("uuid-1"), "uuid-1");
  assert.equal(buildOwnerCustomerKey("owner:uuid-1"), "uuid-1");
  assert.equal(buildOwnerWireSubject("uuid-1"), "owner:uuid-1");
  assert.equal(buildEndUserCustomerKey("eu-id-1"), "eu_eu-id-1");
  assert.equal(buildEndUserCustomerKey("eu_eu-id-1"), "eu_eu-id-1");
  assert.equal(
    buildSandboxEndUserCustomerKey("eu-id-1"),
    "sbx_eu_eu-id-1",
  );
  assert.equal(
    buildSandboxEndUserCustomerKey("eu_eu-id-1"),
    "sbx_eu_eu-id-1",
  );
  assert.equal(isSandboxEndUserCustomerKey("sbx_eu_eu-id-1"), true);
  assert.equal(isSandboxEndUserCustomerKey("eu_eu-id-1"), false);
  assert.equal(isEndUserCustomerKey("sbx_eu_eu-id-1"), true);
  assert.equal(isOwnerCustomerKey("sbx_eu_eu-id-1"), false);
  assert.equal(parseEndUserCustomerKey("sbx_eu_eu-id-1"), "eu-id-1");
  assert.deepEqual(parseCustomerKey("sbx_eu_eu-id-1"), {
    kind: "end_user",
    endUserId: "eu-id-1",
  });
  assert.equal(isOwnerCustomerKey("uuid-1"), true);
  assert.equal(isOwnerCustomerKey("owner:uuid-1"), true);
  assert.equal(isOwnerCustomerKey("app_x:uuid-1"), false);
  assert.equal(isOwnerCustomerKey("eu_eu-id-1"), false);
  assert.equal(isEndUserCustomerKey("eu_eu-id-1"), true);
  assert.equal(isEndUserCustomerKey("uuid-1"), false);
  assert.equal(isOwnerWireSubject("owner:uuid-1"), true);
  assert.equal(isOwnerWireSubject("uuid-1"), false);
  assert.equal(parseOwnerCustomerKey("owner:uuid-1"), "uuid-1");
  assert.equal(parseOwnerCustomerKey("uuid-1"), "uuid-1");
  assert.equal(parseOwnerCustomerKey("eu_eu-id-1"), null);
  assert.equal(parseEndUserCustomerKey("eu_eu-id-1"), "eu-id-1");
  assert.equal(isEndUserRowId("eu-id-1"), false);
  assert.equal(isEndUserRowId("billing_1"), false);
  assert.equal(isEndUserRowId("tenant"), false);
  assert.equal(
    isEndUserRowId("550e8400-e29b-41d4-a716-446655440000"),
    true,
  );
  assert.equal(
    isEndUserRowId("550E8400-E29B-41D4-A716-446655440000"),
    true,
  );
  assert.deepEqual(parseCustomerKey("uuid-1"), {
    kind: "platform_user",
    userId: "uuid-1",
  });
  assert.deepEqual(parseCustomerKey("eu_eu-id-1"), {
    kind: "end_user",
    endUserId: "eu-id-1",
  });
  assert.deepEqual(parseCustomerKey("app_x:ext-1"), {
    kind: "legacy_compound",
    clientId: "app_x",
    externalUserId: "ext-1",
  });
  assert.equal(normalizePlatformUserId("owner:uuid-1"), "uuid-1");
  assert.equal(normalizePlatformUserId("user:uuid-1"), "uuid-1");
  assert.equal(normalizePlatformUserId("uuid-1"), "uuid-1");
  assert.equal(normalizePlatformUserId("eu_eu-id-1"), "eu_eu-id-1");
  assert.deepEqual(
    buildOwnerMeterSubjects("uuid-1", ["app_aaa"]).sort(),
    ["app_aaa:owner:uuid-1", "app_aaa:uuid-1", "owner:uuid-1", "uuid-1"].sort(),
  );
});

test("isMintUserSignerTokenRequest detects mint scope", () => {
  const params = new URLSearchParams({
    grant_type: "client_credentials",
    scope: SIGN_MINT_USER_TOKEN_SCOPE,
    external_user_id: "u1",
  });
  assert.equal(isMintUserSignerTokenRequest(params), true);
});

test("dateKeyFromMeterWindow returns UTC date key", () => {
  assert.equal(
    dateKeyFromMeterWindow({ windowStart: new Date("2026-05-06T15:00:00Z") }),
    "2026-05-06",
  );
});

test("dateKeyFromMeterWindow renders the day in the given timezone", () => {
  // Berlin midnight on Dec 13 is 2026-12-12T23:00:00Z; a UTC slice would say Dec 12.
  assert.equal(
    dateKeyFromMeterWindow({ windowStart: new Date("2026-12-12T23:00:00Z") }, "Europe/Berlin"),
    "2026-12-13",
  );
  // New York midnight on Dec 13 is 2026-12-13T05:00:00Z.
  assert.equal(
    dateKeyFromMeterWindow({ windowStart: new Date("2026-12-13T05:00:00Z") }, "America/New_York"),
    "2026-12-13",
  );
  // The default stays UTC.
  assert.equal(
    dateKeyFromMeterWindow({ windowStart: new Date("2026-12-12T23:00:00Z") }),
    "2026-12-12",
  );
});

test("buildMeterQuery sends windowTimeZone only when a timezone is given", () => {
  const base = {
    clientId: "app_1",
    windowSize: "DAY" as const,
    groupBy: ["client_id"] as const,
    startDate: "2026-07-01T00:00:00.000Z",
    endDate: "2026-07-31T23:59:59.999Z",
  };
  const withZone = buildMeterQuery({ ...base, timeZone: "America/New_York" });
  assert.equal(withZone.windowTimeZone, "America/New_York");

  const withoutZone = buildMeterQuery({ ...base });
  assert.equal("windowTimeZone" in withoutZone, false);

  const nullZone = buildMeterQuery({ ...base, timeZone: null });
  assert.equal("windowTimeZone" in nullZone, false);
});

test("aggregatePipelineModelRows sums fee and count by pipeline/model", () => {
  const rows = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 1000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
      {
        value: 500,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
    ] as never,
    countRows: [
      {
        value: 2,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.ok(row);
  assert.equal(row.pipeline, "text-to-image");
  assert.equal(row.requestCount, 2);
  assert.equal(row.networkFeeUsdMicros, "1500");
});

test("aggregatePipelineModelRows prefers app and falls back to historical model_id", () => {
  const fromApp = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 10,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live",
          app: "livepeer-example/hello-world",
        },
      },
    ] as never,
    countRows: [
      {
        value: 1,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live",
          app: "livepeer-example/hello-world",
        },
      },
    ] as never,
  });
  assert.equal(fromApp[0]?.modelId, "livepeer-example/hello-world");

  const fromLegacy = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 10,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "text-to-image",
          model_id: "sdxl",
        },
      },
    ] as never,
    countRows: [
      {
        value: 1,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "text-to-image",
          model_id: "sdxl",
        },
      },
    ] as never,
  });
  assert.equal(fromLegacy[0]?.modelId, "sdxl");

  const lv2v = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 10,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          app: "",
        },
      },
    ] as never,
    countRows: [
      {
        value: 1,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
        },
      },
    ] as never,
  });
  assert.equal(lv2v[0]?.modelId, "live-video-to-video");
});

test("aggregatePipelineModelRows prefers app over unknown model_id", () => {
  const rows = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 1000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          model_id: "unknown",
          app: "live-video-to-video/scope",
        },
      },
    ] as never,
    countRows: [
      {
        value: 4,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          model_id: "unknown",
          app: "live-video-to-video/scope",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.pipeline, "live-video-to-video");
  assert.equal(rows[0]?.modelId, "live-video-to-video/scope");
  assert.equal(rows[0]?.requestCount, 4);
});

test("owner_rollup actors cannot see each other's pipeline_model rows", () => {
  const feeRows = [
    {
      value: 1000,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-a",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
    {
      value: 9000,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-b",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
  ] as never;
  const countRows = [
    {
      value: 1,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-a",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
    {
      value: 3,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-b",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
  ] as never;

  const forA = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows,
    countRows,
    filterExternalUserId: "viewer-a",
  });
  assert.equal(forA.length, 1);
  assert.equal(forA[0]?.networkFeeUsdMicros, "1000");
  assert.equal(forA[0]?.requestCount, 1);

  const forB = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows,
    countRows,
    filterExternalUserId: "viewer-b",
  });
  assert.equal(forB.length, 1);
  assert.equal(forB[0]?.networkFeeUsdMicros, "9000");
  assert.equal(forB[0]?.requestCount, 3);

  const unfiltered = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows,
    countRows,
  });
  assert.equal(unfiltered.length, 1);
  assert.equal(unfiltered[0]?.networkFeeUsdMicros, "10000");
  assert.equal(unfiltered[0]?.requestCount, 4);
});

test("owner_rollup actors cannot see each other's daily_pipeline rows", () => {
  const feeRows = [
    {
      value: 100,
      windowStart: new Date("2026-05-01T00:00:00Z"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-a",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
    {
      value: 200,
      windowStart: new Date("2026-05-01T00:00:00Z"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-b",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
  ] as never;
  const countRows = [
    {
      value: 1,
      windowStart: new Date("2026-05-01T00:00:00Z"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-a",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
    {
      value: 2,
      windowStart: new Date("2026-05-01T00:00:00Z"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-b",
        pipeline: "byoc",
        app: "ffmpeg",
      },
    },
  ] as never;

  const forA = aggregateDailyPipelineModelRows({
    clientId: "app_1",
    feeRows,
    countRows,
    filterExternalUserId: "viewer-a",
  });
  assert.equal(forA.length, 1);
  assert.equal(forA[0]?.networkFeeUsdMicros, "100");
  assert.equal(forA[0]?.requestCount, 1);

  const forB = aggregateDailyPipelineModelRows({
    clientId: "app_1",
    feeRows,
    countRows,
    filterExternalUserId: "viewer-b",
  });
  assert.equal(forB.length, 1);
  assert.equal(forB[0]?.networkFeeUsdMicros, "200");
  assert.equal(forB[0]?.requestCount, 2);
});

test("aggregateManifestRows isolates rollup actors by external_user_id", () => {
  const feeMicrosRows = [
    {
      value: 50,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-a",
        pipeline: "byoc",
        app: "ffmpeg",
        manifest_id: "mid-a",
      },
    },
    {
      value: 75,
      windowStart: new Date("2026-05-01"),
      groupBy: {
        client_id: "app_1",
        external_user_id: "viewer-b",
        pipeline: "byoc",
        app: "ffmpeg",
        manifest_id: "mid-b",
      },
    },
  ] as never;

  const forA = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows,
    feeWeiRows: [],
    billableSecsRows: [],
    filterExternalUserId: "viewer-a",
  });
  assert.equal(forA.length, 1);
  assert.equal(forA[0]?.manifestId, "mid-a");
  assert.equal(forA[0]?.networkFeeUsdMicros, "50");

  const forB = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows,
    feeWeiRows: [],
    billableSecsRows: [],
    filterExternalUserId: "viewer-b",
  });
  assert.equal(forB.length, 1);
  assert.equal(forB[0]?.manifestId, "mid-b");
});

test("aggregateManifestRows sums micros, wei, and billable_secs by manifest_id", () => {
  const rows = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows: [
      {
        value: 1000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "live-video-to-video",
          app: "comfyui",
          manifest_id: "mid-1",
        },
      },
      {
        value: 250,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "nano-banana",
          manifest_id: "mid-1",
        },
      },
      {
        value: 100,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "nano-banana",
          manifest_id: "mid-2",
        },
      },
    ] as never,
    feeWeiRows: [
      {
        value: "5000",
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "live-video-to-video",
          app: "comfyui",
          manifest_id: "mid-1",
        },
      },
      {
        value: 2000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "nano-banana",
          manifest_id: "mid-1",
        },
      },
    ] as never,
    billableSecsRows: [
      {
        value: 30,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "live-video-to-video",
          app: "comfyui",
          manifest_id: "mid-1",
        },
      },
      {
        value: "12.5",
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "nano-banana",
          manifest_id: "mid-1",
        },
      },
    ] as never,
  });

  const byId = new Map(rows.map((r) => [r.manifestId, r]));
  assert.equal(byId.size, 2);
  const mid1 = byId.get("mid-1");
  assert.ok(mid1);
  assert.equal(mid1.networkFeeUsdMicros, "1250");
  assert.equal(mid1.networkFeeUsdExact, "1250");
  assert.equal(mid1.feeWei, "7000");
  assert.equal(mid1.billableSecs, "42.5");
  const mid2 = byId.get("mid-2");
  assert.ok(mid2);
  assert.equal(mid2.networkFeeUsdMicros, "100");
  assert.equal(mid2.feeWei, "0");
  assert.equal(mid2.billableSecs, "0");
});

test("aggregateManifestRows ceils fractional micros once per session", () => {
  const rows = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows: [
      {
        value: 0.3,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
          manifest_id: "mid-dust",
        },
      },
      {
        value: "0.3",
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
          manifest_id: "mid-dust",
        },
      },
      {
        value: 0.3,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
          manifest_id: "mid-dust",
        },
      },
    ] as never,
    feeWeiRows: [] as never,
    billableSecsRows: [] as never,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.networkFeeUsdExact, "0.9");
  assert.equal(rows[0]?.networkFeeUsdMicros, "1");
  assert.equal(rows[0]?.pipeline, "byoc");
  assert.equal(rows[0]?.modelId, "transcode/ffmpeg");
});

test("aggregateManifestRows filters to multi-subject allow-list", () => {
  const rows = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows: [
      {
        value: 100,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "viewer-a",
          pipeline: "byoc",
          app: "m1",
          manifest_id: "mid-a",
        },
      },
      {
        value: 999,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "other-user",
          pipeline: "byoc",
          app: "m1",
          manifest_id: "mid-leak",
        },
      },
      {
        value: 50,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "viewer-b",
          pipeline: "byoc",
          app: "m2",
          manifest_id: "mid-b",
        },
      },
    ] as never,
    feeWeiRows: [
      {
        value: 1000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "viewer-a",
          pipeline: "byoc",
          app: "m1",
          manifest_id: "mid-a",
        },
      },
      {
        value: 5000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "other-user",
          pipeline: "byoc",
          app: "m1",
          manifest_id: "mid-leak",
        },
      },
    ] as never,
    billableSecsRows: [] as never,
    filterExternalUserIds: new Set(["viewer-a", "viewer-b"]),
  });
  const byId = new Map(rows.map((r) => [r.manifestId, r]));
  assert.equal(byId.size, 2);
  assert.equal(byId.get("mid-a")?.networkFeeUsdMicros, "100");
  assert.equal(byId.get("mid-a")?.feeWei, "1000");
  assert.equal(byId.get("mid-b")?.networkFeeUsdMicros, "50");
  assert.equal(byId.get("mid-leak"), undefined);
});

test("aggregateManifestRows empty subject set matches nothing", () => {
  const rows = aggregateManifestRows({
    clientId: "app_1",
    feeMicrosRows: [
      {
        value: 100,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "u1",
          pipeline: "byoc",
          app: "m1",
          manifest_id: "mid-1",
        },
      },
    ] as never,
    feeWeiRows: [] as never,
    billableSecsRows: [] as never,
    filterExternalUserIds: new Set(),
  });
  assert.equal(rows.length, 0);
});

test("meterRowValueToMillis and millisToSecsString preserve fractional seconds", () => {
  assert.equal(meterRowValueToMillis(null), 0n);
  assert.equal(meterRowValueToMillis(12.5), 12500n);
  assert.equal(meterRowValueToMillis("12.5"), 12500n);
  assert.equal(meterRowValueToMillis(1n), 1000n);
  assert.equal(meterRowValueToMillis("x"), 0n);
  assert.equal(meterRowValueToMillis(Number.NaN), 0n);
  assert.equal(millisToSecsString(42500n), "42.5");
  assert.equal(millisToSecsString(0n), "0");
  assert.equal(millisToSecsString(-1500n), "-1.5");
  assert.equal(millisToSecsString(1000n), "1");
});

test("queryOpenMeterUsageByManifest returns test stub rows", async () => {
  __testSetOpenMeterManifestRows("app_stub", [
    {
      manifestId: "m1",
      networkFeeUsdMicros: "10",
      networkFeeUsdExact: "10",
      feeWei: "20",
      billableSecs: "1.5",
    },
  ]);
  assert.equal(readTestManifestStub("app_stub")?.length, 1);
  assert.equal(readTestManifestStub("app_no_stub"), null);
  const rows = await queryOpenMeterUsageByManifest({
    clientId: "app_stub",
    startDate: "2026-07-01T00:00:00.000Z",
    endDate: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.manifestId, "m1");
  assert.equal(rows[0]?.billableSecs, "1.5");

  const missing = await queryOpenMeterUsageByManifest({
    clientId: "app_no_stub",
  });
  assert.deepEqual(missing, []);
});

test("parseSafeWeiNumber accepts safe integers and rejects invalid Wei", () => {
  assert.equal(parseSafeWeiNumber("123"), 123);
  assert.equal(parseSafeWeiNumber(" 42 "), 42);
  assert.equal(parseSafeWeiNumber(""), undefined);
  assert.equal(parseSafeWeiNumber("-1"), undefined);
  assert.equal(parseSafeWeiNumber("1.5"), undefined);
  assert.equal(parseSafeWeiNumber("1e18"), undefined);
  assert.equal(parseSafeWeiNumber("NaN"), undefined);
  assert.equal(
    parseSafeWeiNumber(String(Number.MAX_SAFE_INTEGER + 1)),
    undefined,
  );
});

test("OPENMETER_METER_DEFINITIONS includes analytics meters with manifest_id", () => {
  const bySlug = new Map(OPENMETER_METER_DEFINITIONS.map((m) => [m.slug, m]));
  for (const slug of [
    FEE_WEI_METER,
    NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
    BILLABLE_SECS_METER,
  ]) {
    const meter = bySlug.get(slug);
    assert.ok(meter, `missing meter ${slug}`);
    assert.equal(meter.aggregation, "SUM");
    assert.ok(meter.groupBy && "manifest_id" in meter.groupBy);
    assert.equal(meter.groupBy.manifest_id, "$.manifest_id");
  }
  const billingGroupBy = bySlug.get(NETWORK_FEE_USD_MICROS_METER)?.groupBy;
  assert.ok(billingGroupBy);
  assert.equal("manifest_id" in billingGroupBy, false);
  assert.equal(billingGroupBy.app, "$.app");
  assert.equal("model_id" in billingGroupBy, false);
  for (const slug of [
    FEE_WEI_METER,
    NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
    BILLABLE_SECS_METER,
  ]) {
    const meter = bySlug.get(slug);
    assert.equal(meter?.groupBy?.app, "$.app");
    assert.equal(meter?.groupBy && "model_id" in meter.groupBy, false);
  }
});

test("buildOpenMeterUsageResponse includes byManifest for groupBy=manifest", () => {
  const response = buildOpenMeterUsageResponse({
    clientId: "app_1",
    groupBy: "manifest",
    rows: [
      {
        externalUserId: "u1",
        requestCount: 3,
        networkFeeUsdMicros: "1500",
      },
    ],
    manifestRows: [
      {
        manifestId: "mid-1",
        networkFeeUsdMicros: "1500",
        networkFeeUsdExact: "1500",
        feeWei: "9000",
        billableSecs: "45",
      },
    ],
  });
  assert.equal(
    (response.totals as { networkFeeUsdMicros: string }).networkFeeUsdMicros,
    "1500",
  );
  const byManifest = response.byManifest as Array<{
    manifestId: string;
    feeWei: string;
    billableSecs: string;
    requestCount?: number;
  }>;
  assert.equal(byManifest.length, 1);
  assert.equal(byManifest[0]?.manifestId, "mid-1");
  assert.equal(byManifest[0]?.feeWei, "9000");
  assert.equal(byManifest[0]?.billableSecs, "45");
  assert.equal(byManifest[0]?.requestCount, undefined);
});

test("aggregatePipelineModelRows preserves sub-$0.0001 micros from string meter values", () => {
  const rows = aggregatePipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: "34",
        windowStart: new Date("2026-07-11"),
        groupBy: {
          client_id: "app_1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
        },
      },
      {
        value: 34,
        windowStart: new Date("2026-07-11"),
        groupBy: {
          client_id: "app_1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
        },
      },
    ] as never,
    countRows: [
      {
        value: "2",
        windowStart: new Date("2026-07-11"),
        groupBy: {
          client_id: "app_1",
          pipeline: "byoc",
          app: "transcode/ffmpeg",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.ok(row);
  assert.equal(row.requestCount, 2);
  assert.equal(row.networkFeeUsdMicros, "68");
});

test("aggregateUserPipelineModelRows sums fee and count by user/pipeline/model", () => {
  const rows = aggregateUserPipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 1000,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "user-a",
          pipeline: "live-video-to-video",
          app: "streamdiffusion-sdxl",
        },
      },
      {
        value: 500,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "user-a",
          pipeline: "live-video-to-video",
          app: "unknown",
        },
      },
    ] as never,
    countRows: [
      {
        value: 300,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "user-a",
          pipeline: "live-video-to-video",
          app: "streamdiffusion-sdxl",
        },
      },
      {
        value: 33,
        windowStart: new Date("2026-05-01"),
        groupBy: {
          client_id: "app_1",
          external_user_id: "user-a",
          pipeline: "live-video-to-video",
          app: "unknown",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 2);
  const sdxl = rows.find((row) => row.modelId === "streamdiffusion-sdxl");
  const lv2v = rows.find((row) => row.modelId === "live-video-to-video");
  assert.ok(sdxl);
  assert.ok(lv2v);
  assert.equal(sdxl.externalUserId, "user-a");
  assert.equal(sdxl.requestCount, 300);
  assert.equal(sdxl.networkFeeUsdMicros, "1000");
  assert.equal(lv2v.requestCount, 33);
  assert.equal(lv2v.networkFeeUsdMicros, "500");
});

test("aggregateDailyPipelineModelRows sums fee and count by pipeline/model/day", () => {
  const rows = aggregateDailyPipelineModelRows({
    clientId: "app_1",
    feeRows: [
      {
        value: 100,
        windowStart: new Date("2026-06-02T00:00:00Z"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          app: "streamdiffusion",
        },
      },
    ] as never,
    countRows: [
      {
        value: 5,
        windowStart: new Date("2026-06-02T00:00:00Z"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          app: "streamdiffusion",
        },
      },
      {
        value: 14,
        windowStart: new Date("2026-06-03T00:00:00Z"),
        groupBy: {
          client_id: "app_1",
          pipeline: "live-video-to-video",
          app: "streamdiffusion",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 2);
  const first = rows[0];
  const second = rows[1];
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.date, "2026-06-02");
  assert.equal(first.requestCount, 5);
  assert.equal(second.date, "2026-06-03");
  assert.equal(second.requestCount, 14);
});

test("aggregateDailyRequestCounts sums requests per day", () => {
  const byDay = aggregateDailyRequestCounts({
    clientId: "app_1",
    countRows: [
      {
        value: 3,
        windowStart: new Date("2026-05-06T00:00:00Z"),
        groupBy: { client_id: "app_1", external_user_id: "u1" },
      },
      {
        value: 2,
        windowStart: new Date("2026-05-06T00:00:00Z"),
        groupBy: { client_id: "app_1", external_user_id: "u2" },
      },
      {
        value: 1,
        windowStart: new Date("2026-05-07T00:00:00Z"),
        groupBy: { client_id: "app_1", external_user_id: "u1" },
      },
    ] as never,
  });
  assert.equal(byDay.get("2026-05-06"), 5);
  assert.equal(byDay.get("2026-05-07"), 1);
});

test("buildOpenMeterUsageResponse aggregates totals and byUser", () => {
  const response = buildOpenMeterUsageResponse({
    clientId: "app_1",
    startDate: "2026-01-01",
    endDate: "2026-01-31",
    groupBy: "user",
    rows: [
      {
        externalUserId: "u1",
        requestCount: 2,
        networkFeeUsdMicros: "1000",
      },
      {
        externalUserId: "u2",
        requestCount: 1,
        networkFeeUsdMicros: "500",
      },
    ],
  });
  const totals = response.totals;
  assert.ok(totals && typeof totals === "object");
  assert.equal((totals as { requestCount: number }).requestCount, 3);
  assert.equal((totals as { networkFeeUsdMicros: string }).networkFeeUsdMicros, "1500");
  assert.equal(Array.isArray(response.byUser) ? response.byUser.length : 0, 2);
});

test("buildOpenMeterUsageResponse does not copy network fee into endUserBillable", () => {
  const response = buildOpenMeterUsageResponse({
    clientId: "app_1",
    startDate: "2026-01-01",
    endDate: "2026-01-31",
    groupBy: "none",
    rows: [
      {
        externalUserId: "u1",
        requestCount: 1,
        networkFeeUsdMicros: "1000",
      },
    ],
  });
  const totals = response.totals as Record<string, unknown>;
  assert.equal(totals.networkFeeUsdMicros, "1000");
  assert.equal("endUserBillableUsdMicros" in totals, false);
});

test("ensureOpenMeterCustomer returns existing id and key", async () => {
  resetEnsuredCustomerCacheForTests();
  const client = {
    customers: {
      get: async (key: string) => ({
        id: "om-cust-1",
        key,
        usageAttribution: { subjectKeys: [key] },
      }),
      update: async () => {
        throw new Error("should not update when subject key present");
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  const identity = await ensureOpenMeterCustomer(
    openMeterTestClient(client),
    "app_1:user-1",
    "User One",
  );
  assert.deepEqual(identity, { id: "om-cust-1", key: "app_1:user-1" });
});

test("ensureOpenMeterCustomer repairs missing usageAttribution subjectKeys", async () => {
  resetEnsuredCustomerCacheForTests();
  let updatedSubjectKeys: string[] | undefined;
  const client = {
    customers: {
      get: async (key: string) => ({
        id: "om-cust-1",
        key,
        usageAttribution: { subjectKeys: [] },
      }),
      listSubscriptions: async () => ({ items: [] }),
      update: async (_id: string, input: { usageAttribution: { subjectKeys: string[] } }) => {
        updatedSubjectKeys = input.usageAttribution.subjectKeys;
        return { id: "om-cust-1", key: "app_1:user-1" };
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  const identity = await ensureOpenMeterCustomer(
    openMeterTestClient(client),
    "app_1:user-1",
    "User One",
  );
  assert.deepEqual(identity, { id: "om-cust-1", key: "app_1:user-1" });
  assert.deepEqual(updatedSubjectKeys, ["app_1:user-1"]);
});

test("ensureOpenMeterCustomer preserves settlement metadata on subject-key repair", async () => {
  resetEnsuredCustomerCacheForTests();
  let updatedMetadata: Record<string, string> | undefined;
  const settlement = {
    stripe_charge_model: "direct",
    stripe_connect_account_id: "acct_1U1ELc06T9MFDxzI",
  };
  const customerRecord = {
    id: "om-cust-1",
    key: "app_1:user-1",
    name: "app_1:user-1",
    usageAttribution: { subjectKeys: [] as string[] },
    // After Konnect normalize, labels land here as metadata.
    metadata: { ...settlement },
  };
  const client = {
    customers: {
      get: async () => customerRecord,
      list: async () => ({ items: [customerRecord] }),
      listSubscriptions: async () => ({ items: [] }),
      update: async (
        _id: string,
        input: {
          usageAttribution?: { subjectKeys: string[] };
          metadata?: Record<string, string>;
        },
      ) => {
        updatedMetadata = input.metadata;
        return customerRecord;
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  await ensureOpenMeterCustomer(openMeterTestClient(client), "app_1:user-1");
  assert.deepEqual(updatedMetadata, settlement);
});

test("ensureOpenMeterCustomer creates customer when missing", async () => {
  const client = {
    customers: {
      get: async () => {
        throw new Error("not found");
      },
      create: async (input: { key: string; name: string }) => ({
        id: "om-new",
        key: input.key,
      }),
    },
  };

  const identity = await ensureOpenMeterCustomer(openMeterTestClient(client), "app_1:user-2");
  assert.deepEqual(identity, { id: "om-new", key: "app_1:user-2" });
});

test("ensureOwnerCustomer attaches transitional keys only on create", async () => {
  resetEnsuredCustomerCacheForTests();
  let updatedSubjectKeys: string[] | undefined;
  let createdBody: {
    key?: string;
    usageAttribution?: { subjectKeys?: string[] };
  } | undefined;
  const ownerKey = "uuid-1";
  const customerRecord = {
    id: "om-owner-1",
    key: ownerKey,
    name: ownerKey,
    usageAttribution: { subjectKeys: [ownerKey] },
  };
  let exists = false;
  const client = {
    customers: {
      get: async () => {
        if (!exists) throw new Error("not found");
        return customerRecord;
      },
      list: async () => ({ items: exists ? [customerRecord] : [] }),
      update: async (
        _id: string,
        input: { usageAttribution: { subjectKeys: string[] } },
      ) => {
        updatedSubjectKeys = input.usageAttribution.subjectKeys;
        customerRecord.usageAttribution = { subjectKeys: updatedSubjectKeys };
        return customerRecord;
      },
      create: async (input: {
        key: string;
        usageAttribution: { subjectKeys: string[] };
      }) => {
        createdBody = input;
        exists = true;
        return { id: "om-owner-1", key: input.key };
      },
    },
  };

  const identity = await ensureOwnerCustomerWireSubjects(
    openMeterTestClient(client),
    "uuid-1",
    ["app_aaa", "app_bbb"],
  );
  assert.deepEqual(identity, { id: "om-owner-1", key: ownerKey });
  assert.equal(createdBody?.key, ownerKey);
  assert.deepEqual(createdBody?.usageAttribution?.subjectKeys, [ownerKey]);
  assert.deepEqual(
    [...(updatedSubjectKeys ?? [])].sort(),
    [
      "app_aaa:owner:uuid-1",
      "app_aaa:uuid-1",
      "app_bbb:owner:uuid-1",
      "app_bbb:uuid-1",
      "owner:uuid-1",
      "uuid-1",
    ].sort(),
  );
});

test("ensureOwnerCustomer keeps settlement subject only on existing customers", async () => {
  resetEnsuredCustomerCacheForTests();
  let updateCalls = 0;
  let updatedSubjectKeys: string[] | undefined;
  const ownerKey = "uuid-1";
  const customerRecord = {
    id: "om-owner-1",
    key: ownerKey,
    name: ownerKey,
    usageAttribution: { subjectKeys: [ownerKey] },
    metadata: {} as Record<string, string>,
  };
  const client = {
    customers: {
      get: async () => customerRecord,
      list: async () => ({ items: [customerRecord] }),
      listSubscriptions: async () => ({ items: [] }),
      update: async (
        _id: string,
        input: {
          usageAttribution?: { subjectKeys: string[] };
          metadata?: Record<string, string>;
        },
      ) => {
        updateCalls += 1;
        if (input.usageAttribution) {
          updatedSubjectKeys = input.usageAttribution.subjectKeys;
          customerRecord.usageAttribution = { subjectKeys: updatedSubjectKeys };
        }
        if (input.metadata) {
          customerRecord.metadata = input.metadata;
        }
        return customerRecord;
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  const identity = await ensureOwnerCustomerWireSubjects(
    openMeterTestClient(client),
    "uuid-1",
    ["app_aaa", "app_bbb"],
  );
  assert.deepEqual(identity, { id: "om-owner-1", key: ownerKey });
  // Bare settlement key already present; update re-sends the same set (Konnect
  // PUT is a full replace, so omitting it would wipe subject_keys).
  assert.deepEqual(updatedSubjectKeys, [ownerKey]);
  assert.equal(customerRecord.metadata.pymthouse_owner_user_id, "uuid-1");
  assert.equal(customerRecord.metadata.pymthouse_owned_client_ids, undefined);
  assert.ok(updateCalls >= 1);
});

test("ensureOpenMeterCustomer soft-fails subject update when subscription is active", async () => {
  const client = {
    customers: {
      get: async (key: string) => ({
        id: "om-owner-1",
        key,
        name: key,
        usageAttribution: { subjectKeys: [] },
      }),
      listSubscriptions: async () => ({ items: [] }),
      update: async () => {
        throw new Error(
          "Request failed (https://us.api.konghq.com/v3/openmeter/customers/x) [400]: validation error: cannot change subject keys for customer with active subscriptions",
        );
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  const identity = await ensureOpenMeterCustomer(
    openMeterTestClient(client),
    "owner:uuid-1",
  );
  assert.deepEqual(identity, { id: "om-owner-1", key: "owner:uuid-1" });
});

test("ensureOpenMeterCustomer skips subject update when active sub is known", async () => {
  let updateCalls = 0;
  const client = {
    customers: {
      get: async (key: string) => ({
        id: "om-owner-1",
        key,
        name: key,
        usageAttribution: { subjectKeys: [] },
      }),
      listSubscriptions: async () => ({
        items: [{ id: "sub-1", status: "active" }],
      }),
      update: async () => {
        updateCalls += 1;
        throw new Error("should not update");
      },
      create: async () => {
        throw new Error("should not create");
      },
    },
  };

  const identity = await ensureOpenMeterCustomer(
    openMeterTestClient(client),
    "owner:uuid-1",
  );
  assert.deepEqual(identity, { id: "om-owner-1", key: "owner:uuid-1" });
  assert.equal(updateCalls, 0);
});

test("buildUsageMeterSubjects dual-reads bare owner and compound forms", async () => {
  const { buildUsageMeterSubjects, buildExternalUserIdMatchKeys } = await import(
    "./usage-read"
  );
  const subjects = buildUsageMeterSubjects("app_aaa", "uuid-1").sort();
  assert.deepEqual(
    subjects,
    [
      "app_aaa:owner:uuid-1",
      "app_aaa:uuid-1",
      "owner:uuid-1",
      "uuid-1",
    ].sort(),
  );
  const keys = buildExternalUserIdMatchKeys("owner:uuid-1");
  assert.equal(keys.has("uuid-1"), true);
  assert.equal(keys.has("owner:uuid-1"), true);
});

test("aggregateUserRows merges transitional owner groupBy external_user_id values", async () => {
  const { aggregateUserPipelineModelRows } = await import("./usage-read");
  const rows = aggregateUserPipelineModelRows({
    clientId: "app_1",
    filterExternalUserId: "uuid-owner",
    feeRows: [
      {
        value: "100",
        groupBy: {
          client_id: "app_1",
          external_user_id: "uuid-owner",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
      {
        value: "50",
        groupBy: {
          client_id: "app_1",
          external_user_id: "owner:uuid-owner",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
    ] as never,
    countRows: [
      {
        value: 2,
        groupBy: {
          client_id: "app_1",
          external_user_id: "uuid-owner",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
      {
        value: 1,
        groupBy: {
          client_id: "app_1",
          external_user_id: "owner:uuid-owner",
          pipeline: "text-to-image",
          app: "sdxl",
        },
      },
    ] as never,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.externalUserId, "uuid-owner");
  assert.equal(rows[0]?.requestCount, 3);
  assert.equal(rows[0]?.networkFeeUsdMicros, "150");
});

test("listTenantInvoices scopes billing.invoices.list to tenant customer ids", async () => {
  const listedCustomers: string[][] = [];
  const client = {
    customers: {
      list: async (input: { key: string; page: number; pageSize: number }) => ({
        items: [
          { id: "cust-a", key: "app_1:alpha" },
          { id: "cust-b", key: "app_1:beta" },
          { id: "cust-other", key: "app_2:gamma" },
        ],
        page: input.page,
        pageSize: input.pageSize,
      }),
    },
    billing: {
      invoices: {
        list: async (input: { customers: string[] }) => {
          listedCustomers.push(input.customers);
          return {
            items: input.customers.map((customerId) => ({
              id: `inv-${customerId}`,
              status: "paid",
              currency: "USD",
              totals: { total: "10.00" },
              customer: { id: customerId, key: `${customerId}-key` },
            })),
          };
        },
      },
    },
  };

  const result = await listTenantInvoices({
    client: client as never,
    clientId: "app_1",
    page: 1,
    pageSize: 10,
  });

  assert.deepEqual(listedCustomers, [["cust-a", "cust-b"]]);
  assert.equal(result.items.length, 2);
  assert.equal(result.totalCount, 2);
});

test("listTenantInvoices returns empty when no customers match", async () => {
  let invoiceListCalls = 0;
  const client = {
    customers: {
      list: async () => ({ items: [] }),
    },
    billing: {
      invoices: {
        list: async () => {
          invoiceListCalls += 1;
          return { items: [] };
        },
      },
    },
  };

  const result = await listTenantInvoices({
    client: client as never,
    clientId: "app_missing",
    includeOwnerWallet: false,
  });

  assert.deepEqual(result.items, []);
  assert.equal(result.totalCount, 0);
  assert.equal(invoiceListCalls, 0);
});

test("listOwnerWalletInvoices lists bare and owner: wire customer ids", async () => {
  const listedKeys: string[] = [];
  const listedCustomers: string[][] = [];
  const client = {
    customers: {
      list: async (input: { key: string }) => {
        listedKeys.push(input.key);
        if (input.key === "uuid-owner") {
          return { items: [{ id: "cust-bare", key: "uuid-owner" }] };
        }
        if (input.key === "owner:uuid-owner") {
          return { items: [{ id: "cust-wire", key: "owner:uuid-owner" }] };
        }
        return { items: [] };
      },
    },
    billing: {
      invoices: {
        list: async (input: { customers: string[] }) => {
          listedCustomers.push([...input.customers].sort());
          return {
            items: input.customers.map((customerId) => ({
              id: `inv-${customerId}`,
              number: `N-${customerId}`,
              status: "issued",
              currency: "USD",
              totals: { total: "5.00" },
              customer: { id: customerId, key: customerId },
              issuedAt: new Date("2026-07-01T00:00:00.000Z"),
            })),
          };
        },
      },
    },
  };

  const result = await listOwnerWalletInvoices({
    client: client as never,
    ownerUserId: "uuid-owner",
    page: 1,
    pageSize: 10,
  });

  assert.deepEqual(listedKeys.sort(), ["owner:uuid-owner", "uuid-owner"]);
  assert.deepEqual(listedCustomers, [["cust-bare", "cust-wire"].sort()]);
  assert.equal(result.items.length, 2);
  assert.equal(result.totalCount, 2);
});

test("listOwnerWalletInvoices returns empty for blank owner id", async () => {
  const client = {
    customers: { list: async () => ({ items: [{ id: "x", key: "y" }] }) },
    billing: { invoices: { list: async () => ({ items: [] }) } },
  };
  const result = await listOwnerWalletInvoices({
    client: client as never,
    ownerUserId: "   ",
  });
  assert.deepEqual(result.items, []);
});

test("mapPymthousePlanToOpenMeterCreate maps subscription flat fee and included allowance", async () => {
  const omPlan = await mapPymthousePlanToOpenMeterCreate({
    clientId: "app_1",
    plan: {
      id: "plan-1",
      clientId: "app_1",
      name: "Pro",
      type: "subscription",
      priceAmount: "29.00",
      priceCurrency: "USD",
      status: "active",
      phaseOutAt: null,
      replacementPlanId: null,
      includedUsdMicros: "5000000",
      overageRateUsd: "0.0000015",
      includedUnits: null,
      billingCycle: "monthly",
      chargeThresholdUsdMicros: null,
      discoveryProfileId: null,
      isNetworkDefault: false,
      isStarterDefault: false,
      openmeterPlanId: null,
      openmeterPlanVersion: null,
      lastSyncedAt: null,
      syncError: null,
      createdAt: "",
      updatedAt: "",
    },
    capabilities: [],
    client: {
      features: {
        list: async () => [],
        create: async () => ({}),
      },
    } as never,
  });

  assert.ok(omPlan);
  const { buildOpenMeterPlanKey } = await import("./plans-sync");
  const phase = omPlan.phases[0];
  assert.ok(phase);
  assert.equal(omPlan.key, buildOpenMeterPlanKey("app_1", "plan-1"));
  const phaseCards = rateCardsFromPlanPhase(phase);
  assert.equal(phaseCards.length, 2);
  const flatFee = phaseCards[0];
  const usage = phaseCards[1];
  assert.ok(flatFee);
  assert.ok(usage);
  assert.equal(flatFee.type, "flat_fee");
  assert.equal((flatFee as { price: { amount: string } }).price.amount, "29.00");
  assert.equal((usage as { price: { amount: string } }).price.amount, "0.0000015");
  assert.equal(
    (omPlan as { billingCadence?: string }).billingCadence ??
      (omPlan as { billing_cadence?: string }).billing_cadence,
    "P1M",
  );
  assert.equal(
    (flatFee as { billingCadence?: string; billing_cadence?: string }).billingCadence ??
      (flatFee as { billing_cadence?: string }).billing_cadence,
    "P1M",
  );
});

test("mapPymthousePlanToOpenMeterCreate uses weekly billing cadence", async () => {
  const omPlan = await mapPymthousePlanToOpenMeterCreate({
    clientId: "app_1",
    plan: {
      id: "plan-weekly",
      clientId: "app_1",
      name: "Weekly Pro",
      type: "subscription",
      priceAmount: "7.00",
      priceCurrency: "USD",
      status: "active",
      phaseOutAt: null,
      replacementPlanId: null,
      includedUsdMicros: "1000000",
      overageRateUsd: "0.000001",
      includedUnits: null,
      billingCycle: "weekly",
      chargeThresholdUsdMicros: null,
      discoveryProfileId: null,
      isNetworkDefault: false,
      isStarterDefault: false,
      openmeterPlanId: null,
      openmeterPlanVersion: null,
      lastSyncedAt: null,
      syncError: null,
      createdAt: "",
      updatedAt: "",
    },
    capabilities: [],
    client: {
      features: {
        list: async () => [],
        create: async () => ({}),
      },
    } as never,
  });

  assert.ok(omPlan);
  assert.equal(
    (omPlan as { billingCadence?: string }).billingCadence ??
      (omPlan as { billing_cadence?: string }).billing_cadence,
    "P1W",
  );
  const phase = omPlan.phases[0];
  assert.ok(phase);
  const phaseCards = rateCardsFromPlanPhase(phase);
  for (const card of phaseCards) {
    assert.equal(
      (card as { billingCadence?: string; billing_cadence?: string }).billingCadence ??
        (card as { billing_cadence?: string }).billing_cadence,
      "P1W",
    );
  }
});

test("mapPymthousePlanToOpenMeterCreate adds per-capability usage rate cards", async () => {
  const createdFeatures: string[] = [];
  const omPlan = await mapPymthousePlanToOpenMeterCreate({
    clientId: "app_1",
    plan: {
      id: "plan-2",
      clientId: "app_1",
      name: "Usage",
      type: "usage",
      priceAmount: "0",
      priceCurrency: "USD",
      status: "active",
      phaseOutAt: null,
      replacementPlanId: null,
      includedUsdMicros: null,
      overageRateUsd: "0.000001",
      includedUnits: null,
      billingCycle: "monthly",
      chargeThresholdUsdMicros: null,
      discoveryProfileId: null,
      isNetworkDefault: false,
      isStarterDefault: false,
      openmeterPlanId: null,
      openmeterPlanVersion: null,
      lastSyncedAt: null,
      syncError: null,
      createdAt: "",
      updatedAt: "",
    },
    capabilities: [
      {
        id: "cap-1",
        planId: "plan-2",
        clientId: "app_1",
        pipeline: "text-to-image",
        modelId: "stabilityai/sdxl",
        slaTargetP95Ms: null,
        maxPricePerUnit: null,
        retailRateUsd: "0.000002",
        openmeterFeatureKey: null,
        createdAt: "",
      },
    ],
    client: {
      features: {
        list: async () => [],
        create: async (input: { key: string }) => {
          createdFeatures.push(input.key);
          return { key: input.key };
        },
      },
    } as never,
  });

  assert.ok(omPlan);
  const phase = omPlan.phases[0];
  assert.ok(phase);
  const capabilityCards = rateCardsFromPlanPhase(phase);
  assert.equal(capabilityCards.length, 1);
  assert.equal(createdFeatures.length, 1);
  const usage = capabilityCards[0];
  assert.ok(usage);
  assert.equal((usage as { price: { amount: string } }).price.amount, "0.000002");
});

test("isOpenMeterPlanNotFoundError detects stale plan id failures", async () => {
  const { isOpenMeterPlanNotFoundError } = await import("./plan-errors");
  assert.equal(isOpenMeterPlanNotFoundError(new Error("Plan not found")), true);
  assert.equal(isOpenMeterPlanNotFoundError({ status: 404 }), true);
  assert.equal(isOpenMeterPlanNotFoundError(new Error("validation failed")), false);
});

test("isOpenMeterConflictError detects duplicate entitlement failures", async () => {
  const { isOpenMeterConflictError } = await import("./plan-errors");
  assert.equal(
    isOpenMeterConflictError(
      new Error(
        "entitlement with id 01KSXHFE4BP5B9VEBKBKPZ10ZQ already exists for feature 01KSXCRRXRFM4MHJWT1SW8HASK",
      ),
    ),
    true,
  );
  assert.equal(isOpenMeterConflictError({ status: 409 }), true);
  assert.equal(isOpenMeterConflictError(new Error("validation failed")), false);
});

test("describeOpenMeterError recovers reasons the SDK drops as undefined", async () => {
  const { describeOpenMeterError } = await import("./plan-errors");

  // Konnect problem body without `detail` — the SDK renders "[409]: undefined".
  const conflict = new Error(
    "Request failed (https://us.api.konghq.com/v3/openmeter/subscriptions) [409]: undefined",
  );
  Object.assign(conflict, {
    title: "Conflict",
    type: "about:blank",
    __raw: { title: "Conflict", status: 409, extra: "customer already has a subscription" },
  });
  const described = describeOpenMeterError(conflict);
  assert.ok(described.includes("[409]: undefined"));
  assert.ok(described.includes("title=Conflict"));
  assert.ok(described.includes("type=about:blank"));
  assert.ok(described.includes("customer already has a subscription"));

  // A plain Error still describes as its message, with nothing appended.
  assert.equal(describeOpenMeterError(new Error("boom")), "boom");

  // Non-serializable __raw is skipped without throwing.
  const circularErr = new Error("wrapped");
  const circularRaw: { self?: unknown } = {};
  circularRaw.self = circularRaw;
  Object.assign(circularErr, { title: "T", type: "U", __raw: circularRaw });
  const circularDescribed = describeOpenMeterError(circularErr);
  assert.ok(circularDescribed.includes("wrapped"));
  assert.ok(circularDescribed.includes("title=T"));
  assert.ok(circularDescribed.includes("type=U"));
  assert.ok(!circularDescribed.includes("raw="));

  // Non-Error values stringify as the primary message.
  assert.equal(describeOpenMeterError("plain-string"), "plain-string");
});

test("isOpenMeterStripeBillingError detects Stripe precondition failures on 409", async () => {
  const { isOpenMeterStripeBillingError, isOpenMeterConflictError } = await import("./plan-errors");
  const stripeErr = new Error(
    "conflict error: invalid billing setup: failed to get stripe customer data: " +
      "customer has no data for stripe app",
  );
  (stripeErr as unknown as { status: number }).status = 409;
  assert.equal(isOpenMeterStripeBillingError(stripeErr), true);
  assert.equal(isOpenMeterConflictError(stripeErr), true);

  // Konnect often omits .status on the thrown Error; message alone must still match.
  const messageOnly = new Error(stripeErr.message);
  assert.equal(isOpenMeterConflictError(messageOnly), true);
  assert.equal(isOpenMeterStripeBillingError(messageOnly), true);

  const unrelated500 = new Error("validation failed");
  (unrelated500 as unknown as { status: number }).status = 500;
  assert.equal(isOpenMeterStripeBillingError(unrelated500), false);
});

test("mapPymthousePlanToOpenMeterCreate skips network default plans", async () => {
  const omPlan = await mapPymthousePlanToOpenMeterCreate({
    clientId: "app_1",
    plan: {
      id: "default",
      clientId: "app_1",
      name: "Network Price",
      type: "usage",
      priceAmount: "0",
      priceCurrency: "USD",
      status: "active",
      phaseOutAt: null,
      replacementPlanId: null,
      includedUsdMicros: null,
      overageRateUsd: null,
      includedUnits: null,
      billingCycle: "monthly",
      chargeThresholdUsdMicros: null,
      discoveryProfileId: null,
      isNetworkDefault: true,
      isStarterDefault: false,
      openmeterPlanId: null,
      openmeterPlanVersion: null,
      lastSyncedAt: null,
      syncError: null,
      createdAt: "",
      updatedAt: "",
    },
    capabilities: [],
  });
  assert.equal(omPlan, null);
});

test("mapPymthousePlanToOpenMeterCreate maps Starter plan with network_spend entitlement", async () => {
  const omPlan = await mapPymthousePlanToOpenMeterCreate({
    clientId: "app_1",
    plan: {
      id: "starter-1",
      clientId: "app_1",
      name: "__pymthouse_starter__",
      type: "usage",
      priceAmount: "0",
      priceCurrency: "USD",
      status: "active",
      phaseOutAt: null,
      replacementPlanId: null,
      includedUsdMicros: "5000000",
      overageRateUsd: null,
      includedUnits: null,
      billingCycle: "monthly",
      chargeThresholdUsdMicros: null,
      discoveryProfileId: null,
      isNetworkDefault: false,
      isStarterDefault: true,
      openmeterPlanId: null,
      openmeterPlanVersion: null,
      lastSyncedAt: null,
      syncError: null,
      createdAt: "",
      updatedAt: "",
    },
    capabilities: [],
    client: {
      features: {
        list: async () => [],
        create: async () => ({}),
      },
    } as never,
  });

  assert.ok(omPlan);
  assert.equal(omPlan.name, "Starter");
  const phase = omPlan.phases[0];
  assert.ok(phase);
  const starterCards = rateCardsFromPlanPhase(phase);
  assert.equal(starterCards.length, 1);
  const usage = starterCards[0];
  assert.ok(usage);
  assert.equal(usage.key, "network_spend");
  assert.equal(usage.featureKey, "network_spend");
  assert.equal(
    (usage.entitlementTemplate as { issueAfterReset?: number } | undefined)
      ?.issueAfterReset,
    5_000_000,
  );
});

test("verifyOpenMeterSubscriptionId returns mapped subscription", async () => {
  const client = {
    subscriptions: {
      get: async (id: string) => ({
        id,
        status: "active",
        plan: { key: "app_1:plan_starter" },
        activeFrom: new Date("2026-01-01T00:00:00.000Z"),
        activeTo: new Date("2026-02-01T00:00:00.000Z"),
      }),
    },
  };

  const view = await verifyOpenMeterSubscriptionId(openMeterTestClient(client), "sub-1");
  assert.deepEqual(view, {
    id: "sub-1",
    status: "active",
    customerId: null,
    planKey: "app_1:plan_starter",
    planId: null,
    activeFrom: "2026-01-01T00:00:00.000Z",
    activeTo: "2026-02-01T00:00:00.000Z",
  });
});

test("verifyOpenMeterSubscriptionId returns null when remote subscription missing", async () => {
  const client = {
    subscriptions: {
      get: async () => {
        throw new Error("not found");
      },
    },
  };

  const view = await verifyOpenMeterSubscriptionId(openMeterTestClient(client), "missing");
  assert.equal(view, null);
});

test("isOpenMeterSubscriptionActive treats scheduled and pending as active", () => {
  assert.equal(isOpenMeterSubscriptionActive("active"), true);
  assert.equal(isOpenMeterSubscriptionActive("scheduled"), true);
  assert.equal(isOpenMeterSubscriptionActive("pending"), true);
  assert.equal(isOpenMeterSubscriptionActive("cancelled"), false);
});

test("verifyOpenMeterPlanId returns null for archived plans", async () => {
  const { verifyOpenMeterPlanId } = await import("./plans-sync");
  const client = {
    plans: {
      get: async () => ({
        id: "plan-archived",
        key: "app_1:starter",
        status: "archived",
      }),
    },
  };

  const view = await verifyOpenMeterPlanId(openMeterTestClient(client), "plan-archived");
  assert.equal(view, null);
});

test("verifyOpenMeterPlanId returns mapped plan", async () => {
  const { verifyOpenMeterPlanId } = await import("./plans-sync");
  const client = {
    plans: {
      get: async (id: string) => ({
        id,
        key: "app_1_plan_abc",
        status: "active",
      }),
    },
  };

  const view = await verifyOpenMeterPlanId(openMeterTestClient(client), "plan-1");
  assert.deepEqual(view, {
    id: "plan-1",
    key: "app_1_plan_abc",
    status: "active",
  });
});

test("verifyOpenMeterPlanId returns null when remote plan missing", async () => {
  const { verifyOpenMeterPlanId } = await import("./plans-sync");
  const client = {
    plans: {
      get: async () => {
        throw new Error("plan not found [404]");
      },
    },
  };

  const view = await verifyOpenMeterPlanId(openMeterTestClient(client), "missing");
  assert.equal(view, null);
});

test("resolveNetworkFeeMeterSlug trims and remaps nanos onto micros", () => {
  assert.equal(resolveNetworkFeeMeterSlug(null), NETWORK_FEE_USD_MICROS_METER);
  assert.equal(resolveNetworkFeeMeterSlug("  "), NETWORK_FEE_USD_MICROS_METER);
  assert.equal(
    resolveNetworkFeeMeterSlug(" network_fee_usd_micros "),
    NETWORK_FEE_USD_MICROS_METER,
  );
  assert.equal(resolveNetworkFeeMeterSlug("network_fee_usd_nanos"), NETWORK_FEE_USD_MICROS_METER);
  assert.equal(resolveNetworkFeeMeterSlug("custom_meter"), "custom_meter");
});
