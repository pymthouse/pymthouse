import test from "node:test";
import assert from "node:assert/strict";

import { unwrapOpenMeterListResult } from "./konnect-catalog";
import {
  buildKonnectUsageRateCard,
  deepCamelToSnake,
  rewriteKonnectPlanRequestBody,
} from "./konnect-plan-body";
import {
  buildKonnectMeterQueryBody,
  isKonnectLabelValue,
  isKonnectMeterQueryGet,
  mapKonnectMeterGranularity,
  normalizeKonnectMeterQueryResponse,
  normalizeKonnectCustomerRecord,
  normalizeKonnectListResponse,
  normalizeKonnectSubscriptionRecord,
  rewriteKonnectInvoiceActionToMeteringV1,
  rewriteKonnectPathname,
  rewriteKonnectRequestBody,
  rewriteKonnectRequestUrl,
  rewriteKonnectSearchParams,
  sanitizeKonnectLabels,
} from "./konnect-routes";
import { createKonnectFetch } from "./konnect-fetch";

const KONNECT_BASE = "https://metering.konghq.com/v3/openmeter";

function fetchTargetUrl(input: Parameters<typeof fetch>[0]): string {
  if (input instanceof Request) {
    return input.url;
  }
  return input.toString();
}

test("createKonnectFetch blocks requests to non-metering origins (SSRF guard)", async () => {
  const konnectFetch = createKonnectFetch(KONNECT_BASE);
  await assert.rejects(
    () => konnectFetch("https://evil.example.com/v3/openmeter/meters/m1", { method: "GET" }),
    /unexpected origin/,
  );
});

test("createKonnectFetch only ever calls fetch on the configured metering origin", async (t) => {
  const calls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    calls.push(new URL(fetchTargetUrl(input)));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });

  const konnectFetch = createKonnectFetch(KONNECT_BASE);
  await konnectFetch(`${KONNECT_BASE}/api/v1/customers`, { method: "GET" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin, "https://metering.konghq.com");
});

test("rewriteKonnectPathname strips api version prefix", () => {
  assert.equal(
    rewriteKonnectPathname("/v3/openmeter/api/v1/customers", "POST"),
    "/v3/openmeter/customers",
  );
  assert.equal(
    rewriteKonnectPathname(
      "/v3/openmeter/api/v2/customers/app_1:user_1/entitlements/network_spend/value",
      "GET",
    ),
    "/v3/openmeter/customers/app_1:user_1/entitlements/network_spend/value",
  );
});

test("rewriteKonnectPathname maps billing profile and customer override paths", () => {
  assert.equal(
    rewriteKonnectPathname("/v3/openmeter/api/v1/billing/profiles", "POST"),
    "/v3/openmeter/profiles",
  );
  assert.equal(
    rewriteKonnectPathname("/v3/openmeter/api/v1/billing/customers/cust_1", "PUT"),
    "/v3/openmeter/customers/cust_1/billing",
  );
});

test("rewriteKonnectRequestUrl maps customer subscriptions to filtered list", () => {
  const url = new URL(
    "https://us.api.konghq.com/v3/openmeter/api/v1/customers/cust_1/subscriptions?pageSize=100",
  );
  const rewritten = rewriteKonnectRequestUrl(url, "GET");
  assert.equal(rewritten.pathname, "/v3/openmeter/subscriptions");
  assert.equal(rewritten.searchParams.get("filter[customer_id][eq]"), "cust_1");
  assert.equal(rewritten.searchParams.get("page[size]"), "100");
});

test("rewriteKonnectInvoiceActionToMeteringV1 moves invoice POSTs off /v3/openmeter", () => {
  assert.equal(
    rewriteKonnectInvoiceActionToMeteringV1(
      "/v3/openmeter/billing/invoices/invoice",
      "POST",
    ),
    "/metering/v1/billing/invoices/invoice",
  );
  assert.equal(
    rewriteKonnectInvoiceActionToMeteringV1(
      "/v3/openmeter/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK/advance",
      "POST",
    ),
    "/metering/v1/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK/advance",
  );
  assert.equal(
    rewriteKonnectInvoiceActionToMeteringV1(
      "/v3/openmeter/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK/snapshot-quantities",
      "POST",
    ),
    "/metering/v1/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK/snapshot-quantities",
  );
  // GET list/detail and non-invoice billing stay on v3.
  assert.equal(
    rewriteKonnectInvoiceActionToMeteringV1(
      "/v3/openmeter/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK",
      "GET",
    ),
    "/v3/openmeter/billing/invoices/01KZJEAJ6E2T497GCHKG8X92TK",
  );
  assert.equal(
    rewriteKonnectInvoiceActionToMeteringV1(
      "/v3/openmeter/billing/invoices/invoice",
      "GET",
    ),
    "/v3/openmeter/billing/invoices/invoice",
  );
});

test("rewriteKonnectRequestUrl routes invoicePendingLines to metering/v1", () => {
  const url = new URL(
    "https://us.api.konghq.com/v3/openmeter/api/v1/billing/invoices/invoice",
  );
  const rewritten = rewriteKonnectRequestUrl(url, "POST");
  assert.equal(rewritten.pathname, "/metering/v1/billing/invoices/invoice");
});

test("createKonnectFetch posts invoicePendingLines to /metering/v1", async (t) => {
  const calls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    calls.push(new URL(fetchTargetUrl(input)));
    return new Response("[]", {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  });

  const konnectFetch = createKonnectFetch(KONNECT_BASE);
  await konnectFetch(`${KONNECT_BASE}/api/v1/billing/invoices/invoice`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      customerId: "01KZJ7S4KGN08E7NN9YQMY4VX0",
      progressiveBillingOverride: true,
    }),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin, "https://metering.konghq.com");
  assert.equal(calls[0].pathname, "/metering/v1/billing/invoices/invoice");
});

test("rewriteKonnectSearchParams maps invoice list customers/statuses to filters", () => {
  const params = rewriteKonnectSearchParams(
    "/api/v1/billing/invoices",
    "GET",
    new URLSearchParams({
      customers: "01KZJ7S4KGN08E7NN9YQMY4VX0",
      statuses: "gathering",
      pageSize: "20",
      page: "1",
    }),
  );
  assert.equal(
    params.get("filter[customer_id][eq]"),
    "01KZJ7S4KGN08E7NN9YQMY4VX0",
  );
  assert.equal(params.get("filter[status][eq]"), "gathering");
  assert.equal(params.get("page[size]"), "20");
  assert.equal(params.get("page[number]"), "1");
  assert.equal(params.get("customers"), null);
  assert.equal(params.get("statuses"), null);
});

test("rewriteKonnectRequestUrl maps events.list subject/limit/from/to to Konnect filters", () => {
  const url = new URL(
    "https://us.api.konghq.com/v3/openmeter/api/v1/events?subject=uuid-owner-1&limit=50&from=2026-07-01T00:00:00.000Z&to=2026-07-31T23:59:59.999Z",
  );
  const rewritten = rewriteKonnectRequestUrl(url, "GET");
  assert.equal(rewritten.pathname, "/v3/openmeter/events");
  assert.equal(rewritten.searchParams.get("filter[subject][eq]"), "uuid-owner-1");
  assert.equal(rewritten.searchParams.get("page[size]"), "50");
  assert.equal(
    rewritten.searchParams.get("filter[time][gte]"),
    "2026-07-01T00:00:00.000Z",
  );
  assert.equal(
    rewritten.searchParams.get("filter[time][lte]"),
    "2026-07-31T23:59:59.999Z",
  );
  assert.equal(rewritten.searchParams.get("subject"), null);
  assert.equal(rewritten.searchParams.get("limit"), null);
  assert.equal(rewritten.searchParams.get("from"), null);
  assert.equal(rewritten.searchParams.get("to"), null);
});

test("rewriteKonnectRequestUrl maps multiple event subjects to oeq", () => {
  const url = new URL("https://us.api.konghq.com/v3/openmeter/api/v1/events");
  url.searchParams.append("subject", "uuid-1");
  url.searchParams.append("subject", "owner:uuid-1");
  url.searchParams.set("limit", "25");
  const rewritten = rewriteKonnectRequestUrl(url, "GET");
  assert.equal(
    rewritten.searchParams.get("filter[subject][oeq]"),
    "uuid-1,owner:uuid-1",
  );
  assert.equal(rewritten.searchParams.get("filter[subject][eq]"), null);
  assert.equal(rewritten.searchParams.get("page[size]"), "25");
});

test("rewriteKonnectRequestUrl maps events.listV2's JSON filter and cursor to Konnect's", () => {
  const url = new URL("https://us.api.konghq.com/v3/openmeter/api/v2/events");
  url.searchParams.set("limit", "100");
  url.searchParams.set("cursor", "MjAyNi0xMi0wN1Q");
  url.searchParams.set(
    "filter",
    JSON.stringify({
      type: { in: ["livepeer.job.delivered", "livepeer.job.cost"] },
      subject: { eq: "09773ee9" },
      time: { gte: "2026-12-01T00:00:00.000Z", lte: "2026-12-31T23:59:59.999Z" },
    }),
  );
  const rewritten = rewriteKonnectRequestUrl(url, "GET");
  assert.equal(rewritten.pathname, "/v3/openmeter/events");
  assert.equal(
    rewritten.searchParams.get("filter[type][oeq]"),
    "livepeer.job.delivered,livepeer.job.cost",
  );
  assert.equal(rewritten.searchParams.get("filter[subject][eq]"), "09773ee9");
  assert.equal(rewritten.searchParams.get("filter[time][gte]"), "2026-12-01T00:00:00.000Z");
  assert.equal(rewritten.searchParams.get("filter[time][lte]"), "2026-12-31T23:59:59.999Z");
  assert.equal(rewritten.searchParams.get("page[after]"), "MjAyNi0xMi0wN1Q");
  assert.equal(rewritten.searchParams.get("page[size]"), "100");
  assert.equal(rewritten.searchParams.get("filter"), null);
  assert.equal(rewritten.searchParams.get("cursor"), null);
});

test("rewriteKonnectRequestUrl drops an events filter that isn't a JSON object", () => {
  const url = new URL("https://us.api.konghq.com/v3/openmeter/api/v2/events?filter=not-json");
  const rewritten = rewriteKonnectRequestUrl(url, "GET");
  assert.equal(rewritten.searchParams.get("filter"), null);
  assert.deepEqual([...rewritten.searchParams.keys()], []);
});

test("unwrapOpenMeterListResult accepts arrays and Konnect page envelopes", () => {
  assert.deepEqual(unwrapOpenMeterListResult([{ id: "1" }]), [{ id: "1" }]);
  assert.deepEqual(unwrapOpenMeterListResult({ data: [{ id: "2" }] }), [{ id: "2" }]);
  assert.deepEqual(unwrapOpenMeterListResult({ items: [{ id: "3" }] }), [{ id: "3" }]);
  assert.deepEqual(unwrapOpenMeterListResult({}), []);
});

test("deepCamelToSnake handles circular references", () => {
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  assert.deepEqual(deepCamelToSnake(circular), { a: 1, self: null });
});

test("rewriteKonnectPlanRequestBody maps plan phases to Konnect snake_case", () => {
  const rewritten = rewriteKonnectPlanRequestBody({
    key: "starter",
    billingCadence: "P1M",
    phases: [
      {
        key: "default",
        name: "Default",
        duration: null,
        rateCards: [
          {
            type: "usage_based",
            key: "network_spend",
            name: "Network usage",
            featureKey: "network_spend",
            billingCadence: "P1M",
            price: { type: "unit", amount: "0.000001" },
          },
        ],
      },
    ],
  }) as {
    billing_cadence: string;
    phases: Array<{ duration?: string | null; rate_cards: Array<Record<string, unknown>> }>;
  };

  assert.equal(rewritten.billing_cadence, "P1M");
  assert.equal(rewritten.phases[0]?.duration, undefined);
  assert.equal(rewritten.phases[0]?.rate_cards[0]?.feature_key, undefined);
  assert.deepEqual(rewritten.phases[0]?.rate_cards[0]?.feature, { key: "network_spend" });
});

test("rewriteKonnectRequestBody rewrites plan PUT bodies", () => {
  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/api/v1/plans/plan_1",
    "PUT",
    {
      billingCadence: "P1M",
      phases: [{ key: "default", name: "Default", duration: null, rateCards: [] }],
    },
  ) as { billing_cadence: string; phases: Array<{ rate_cards: unknown[] }> };

  assert.equal(rewritten.billing_cadence, "P1M");
  assert.ok(Array.isArray(rewritten.phases[0]?.rate_cards));
});

test("rewriteKonnectRequestBody maps customer usageAttribution to snake_case", () => {
  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/api/v1/customers/cust_1",
    "PUT",
    {
      name: "owner:uuid-1",
      usageAttribution: { subjectKeys: ["owner:uuid-1", "app_1:uuid-1"] },
    },
  );
  assert.deepEqual(rewritten, {
    name: "owner:uuid-1",
    usage_attribution: {
      subject_keys: ["owner:uuid-1", "app_1:uuid-1"],
    },
  });
});

test("rewriteKonnectRequestBody maps customer metadata to labels", () => {
  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/api/v1/customers/cust_1",
    "PUT",
    {
      name: "eu_1",
      usageAttribution: { subjectKeys: ["app_1:eu_1"] },
      metadata: {
        stripe_charge_model: "direct",
        stripe_connect_account_id: "acct_1",
        pymthouse_stripe_customer_id: "cus_1",
      },
    },
  );
  assert.deepEqual(rewritten, {
    name: "eu_1",
    usage_attribution: {
      subject_keys: ["app_1:eu_1"],
    },
    labels: {
      stripe_charge_model: "direct",
      stripe_connect_account_id: "acct_1",
      pymthouse_stripe_customer_id: "cus_1",
    },
  });
  assert.equal(
    (rewritten as { metadata?: unknown }).metadata,
    undefined,
  );
});

test("rewriteKonnectRequestBody drops Kong-invalid customer label values", () => {
  assert.equal(isKonnectLabelValue("app_aaa"), true);
  assert.equal(isKonnectLabelValue("app_aaa,app_bbb"), false);
  assert.equal(isKonnectLabelValue("a".repeat(64)), false);
  assert.deepEqual(
    sanitizeKonnectLabels({
      pymthouse_owner_user_id: "uuid-1",
      pymthouse_owned_client_ids: "app_aaa,app_bbb",
    }),
    { pymthouse_owner_user_id: "uuid-1" },
  );

  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/api/v1/customers/cust_1",
    "PUT",
    {
      name: "uuid-1",
      usageAttribution: { subjectKeys: ["uuid-1"] },
      metadata: {
        pymthouse_owner_user_id: "uuid-1",
        pymthouse_owned_client_ids: "app_aaa,app_bbb",
      },
    },
  ) as { labels?: Record<string, string> };

  assert.deepEqual(rewritten.labels, {
    pymthouse_owner_user_id: "uuid-1",
  });
});

test("normalizeKonnectCustomerRecord merges labels into metadata", () => {
  const normalized = normalizeKonnectCustomerRecord({
    id: "01KZQQCY1ZVYN66HBR3V7FJ590",
    key: "app_1:eu_1",
    labels: {
      stripe_charge_model: "direct",
      stripe_connect_account_id: "acct_1",
    },
    metadata: null,
    usage_attribution: { subject_keys: ["app_1:eu_1"] },
  }) as {
    metadata?: Record<string, string>;
    usageAttribution?: { subjectKeys: string[] };
  };

  assert.deepEqual(normalized.metadata, {
    stripe_charge_model: "direct",
    stripe_connect_account_id: "acct_1",
  });
  assert.deepEqual(normalized.usageAttribution?.subjectKeys, ["app_1:eu_1"]);
});

test("rewriteKonnectRequestBody maps customerId to nested customer for subscription create", () => {
  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/api/v1/subscriptions",
    "POST",
    {
      customerId: "cust_1",
      plan: { key: "starter" },
    },
  ) as { customer: { id: string }; plan: { key: string }; customerId?: string };

  assert.deepEqual(rewritten.customer, { id: "cust_1" });
  assert.equal(rewritten.plan.key, "starter");
  assert.equal(rewritten.customerId, undefined);
});

test("rewriteKonnectRequestBody leaves body unchanged when customer already present", () => {
  const body = {
    customer: { key: "app_1:user_1" },
    plan: { key: "starter" },
  };
  const rewritten = rewriteKonnectRequestBody(
    "/v3/openmeter/subscriptions",
    "POST",
    body,
  );
  assert.deepEqual(rewritten, body);
});

test("normalizeKonnectListResponse maps data to items", () => {
  const normalized = normalizeKonnectListResponse({
    data: [{ id: "1" }],
    meta: { page: { number: 1, size: 1 } },
  }) as { items: Array<{ id: string }> };
  assert.equal(normalized.items[0]?.id, "1");
});

test("normalizeKonnectSubscriptionRecord maps plan_id to plan.id", () => {
  const normalized = normalizeKonnectSubscriptionRecord({
    id: "01KTYQQTXB2R0EG6BVG5VZ9ZR1",
    status: "active",
    plan_id: "01KTYQQTGMZXR2TH3NZC4BY6JZ",
  }) as { plan?: { id?: string }; plan_id?: string };
  assert.equal(normalized.plan?.id, "01KTYQQTGMZXR2TH3NZC4BY6JZ");
  assert.equal(normalized.plan_id, undefined);
});

test("buildKonnectUsageRateCard includes usage discounts when provided", () => {
  const card = buildKonnectUsageRateCard({
    key: "network_spend",
    name: "Network usage",
    featureId: "01G65Z755AFWAKHE12NY0CQ9FH",
    unitAmount: "0.000001",
    includedUsdMicros: 5_000_000,
  });
  assert.deepEqual(card.discounts, { usage: "5000000" });
  assert.deepEqual(card.feature, { id: "01G65Z755AFWAKHE12NY0CQ9FH" });
  assert.deepEqual(card.price, { type: "unit", amount: "0.000001" });
});

test("buildKonnectUsageRateCard omits discounts when included amount is absent", () => {
  const card = buildKonnectUsageRateCard({
    key: "network_spend",
    name: "Network usage",
    featureId: "01G65Z755AFWAKHE12NY0CQ9FH",
    unitAmount: "0.000001",
  });
  assert.equal(card.discounts, undefined);
});

test("rewriteKonnectPlanRequestBody preserves rate card discounts", () => {
  const rewritten = rewriteKonnectPlanRequestBody({
    key: "starter",
    billingCadence: "P1M",
    phases: [
      {
        key: "default",
        name: "Default",
        rateCards: [
          {
            type: "usage_based",
            key: "network_spend",
            name: "Network usage",
            featureKey: "network_spend",
            billingCadence: "P1M",
            discounts: { usage: "5000000" },
            price: { type: "unit", amount: "0.000001" },
          },
        ],
      },
    ],
  }) as {
    phases: Array<{ rate_cards: Array<Record<string, unknown>> }>;
  };

  assert.deepEqual(rewritten.phases[0]?.rate_cards[0]?.discounts, { usage: "5000000" });
});

test("isKonnectMeterQueryGet detects SDK meter query GETs", () => {
  assert.equal(
    isKonnectMeterQueryGet(
      "/v3/openmeter/api/v1/meters/network_fee_usd_micros/query",
      "GET",
    ),
    true,
  );
  assert.equal(
    isKonnectMeterQueryGet(
      "/v3/openmeter/meters/network_fee_usd_micros/query",
      "POST",
    ),
    false,
  );
});

test("buildKonnectMeterQueryBody maps query string to Konnect POST body", () => {
  const params = new URLSearchParams();
  params.append("groupBy", "client_id");
  params.append("groupBy", "external_user_id");
  params.set("windowSize", "MONTH");
  params.set("subject", "app_1:user_1");
  params.set("from", "2026-06-01T00:00:00.000Z");
  params.set("to", "2026-06-12T00:00:00.000Z");
  params.set("clientId", "app_1");

  assert.deepEqual(buildKonnectMeterQueryBody(params), {
    group_by_dimensions: ["client_id", "external_user_id"],
    granularity: "P1M",
    from: "2026-06-01T00:00:00.000Z",
    to: "2026-06-12T00:00:00.000Z",
    filters: {
      dimensions: {
        subject: { eq: "app_1:user_1" },
        client_id: { eq: "app_1" },
      },
    },
  });
});

test("buildKonnectMeterQueryBody scopes by clientId without subject", () => {
  const params = new URLSearchParams();
  params.append("groupBy", "client_id");
  params.append("groupBy", "external_user_id");
  params.append("groupBy", "pipeline");
  params.append("groupBy", "app");
  params.set("windowSize", "DAY");
  params.set("from", "2026-07-01T00:00:00.000Z");
  params.set("to", "2026-07-31T23:59:59.999Z");
  params.set("clientId", "app_dashboard_1");

  assert.deepEqual(buildKonnectMeterQueryBody(params), {
    group_by_dimensions: ["client_id", "external_user_id", "pipeline", "app"],
    granularity: "P1D",
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-07-31T23:59:59.999Z",
    filters: {
      dimensions: {
        client_id: { eq: "app_dashboard_1" },
      },
    },
  });
});

test("buildKonnectMeterQueryBody maps windowTimeZone to time_zone", () => {
  const params = new URLSearchParams();
  params.append("groupBy", "client_id");
  params.set("windowSize", "DAY");
  params.set("windowTimeZone", "America/New_York");
  params.set("from", "2026-07-01T00:00:00.000Z");
  params.set("to", "2026-07-31T23:59:59.999Z");
  params.set("clientId", "app_1");

  const body = buildKonnectMeterQueryBody(params);
  assert.equal(body.time_zone, "America/New_York");
  assert.equal(body.granularity, "P1D");
});

test("buildKonnectMeterQueryBody omits time_zone when windowTimeZone is absent", () => {
  const params = new URLSearchParams();
  params.append("groupBy", "client_id");
  params.set("windowSize", "DAY");
  params.set("clientId", "app_1");

  const body = buildKonnectMeterQueryBody(params);
  assert.equal("time_zone" in body, false);
});

test("mapKonnectMeterGranularity maps SDK window sizes", () => {
  assert.equal(mapKonnectMeterGranularity("MONTH"), "P1M");
  assert.equal(mapKonnectMeterGranularity("DAY"), "P1D");
  assert.equal(mapKonnectMeterGranularity("HOUR"), "PT1H");
});

test("normalizeKonnectMeterQueryResponse maps dimensions to groupBy", () => {
  const normalized = normalizeKonnectMeterQueryResponse({
    data: [
      {
        dimensions: { client_id: "app_1", external_user_id: "user_1" },
        from: "2026-06-01T00:00:00.000Z",
        to: "2026-06-02T00:00:00.000Z",
        value: "1500",
      },
    ],
    from: "2026-06-01T00:00:00.000Z",
    to: "2026-06-02T00:00:00.000Z",
  }) as {
    data: Array<{
      groupBy: Record<string, string>;
      windowStart: string;
      windowEnd: string;
      value: number;
    }>;
  };

  assert.deepEqual(normalized.data[0]?.groupBy, {
    client_id: "app_1",
    external_user_id: "user_1",
  });
  assert.equal(normalized.data[0]?.windowStart, "2026-06-01T00:00:00.000Z");
  assert.equal(normalized.data[0]?.value, 1500);
});

test("normalizeKonnectListResponse gives the SDK Konnect's next-page cursor", () => {
  const normalized = normalizeKonnectListResponse({
    data: [{ id: "evt-1" }],
    meta: { page: { size: 1, next: "next-cursor" } },
  }) as { items: unknown[]; nextCursor?: string };
  assert.equal(normalized.nextCursor, "next-cursor");
  const last = normalizeKonnectListResponse({ data: [], meta: { page: { size: 1 } } }) as {
    nextCursor?: string;
  };
  assert.equal(last.nextCursor, undefined);
});
