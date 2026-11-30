import { defineRouteMetadata } from "@/lib/openapi/route-metadata";
import { builderErrorResponses } from "@/lib/openapi/routes/shared";
import { PublicClientIdPathParamSchema } from "@/lib/openapi/schemas/common";
import { OPENAPI_TAGS } from "@/lib/openapi/tags";
import { z } from "@/lib/openapi/zod";

const path = "/api/v1/apps/{clientId}/billing";
const params = z.object({ clientId: PublicClientIdPathParamSchema });
const shared = { tags: [OPENAPI_TAGS.billing], security: [{ m2mBasic: [] }] };
const decimal = z.string().regex(/^[0-9]+$/);
const event = z.object({
  type: z.literal("payment.credited"),
  eventId: z.uuid(),
  appId: z.string(),
  tenantId: z.string(),
  grantId: z.string(),
  allocationId: z.string(),
  endUserId: z.string(),
  amountUsdMicros: decimal,
  currency: z.literal("USD"),
  sourcePaymentId: z.string(),
  livemode: z.boolean(),
  createdAt: z.iso.datetime(),
  sequence: decimal,
}).openapi("PaymentCreditedEvent");

defineRouteMetadata("get", path + "/payment-events", {
  ...shared,
  summary: "Catch up on confirmed prepaid allocation credits",
  description: "In ascending app sequence. Resume after the last durably handled cursor on startup or recovery.",
  request: { params, query: z.object({
    after: decimal.optional().openapi({ description: "Exclusive app cursor, initially 0." }),
    limit: z.coerce.number().int().min(1).max(100).optional().openapi({ default: 50 }),
  }) },
  responses: {
    200: { description: "One page of events", content: { "application/json": {
      schema: z.object({ events: z.array(event), nextCursor: decimal, hasMore: z.boolean() }),
    } } },
    ...builderErrorResponses,
  },
});

defineRouteMetadata("put", path + "/payment-webhook", {
  ...shared,
  summary: "Set the app's payment webhook",
  request: { params, body: { required: true, content: { "application/json": {
    schema: z.object({ url: z.url().openapi({ description: "Public HTTPS receiver URL." }) }),
  } } } },
  responses: {
    200: { description: "Signing secret for this URL", content: { "application/json": {
      schema: z.object({ url: z.url(), signingSecret: z.string() }),
    } } },
    ...builderErrorResponses,
  },
});

defineRouteMetadata("delete", path + "/payment-webhook", {
  ...shared,
  summary: "Cancel queued webhook deliveries and unsubscribe",
  request: { params },
  responses: { 204: { description: "Subscription removed" }, ...builderErrorResponses },
});
