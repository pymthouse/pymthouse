import { defineRouteMetadata } from "@/lib/openapi/route-metadata";
import {
  ExternalUserIdParamSchema,
  OAuthErrorSchema,
  PublicClientIdPathParamSchema,
} from "@/lib/openapi/schemas/common";
import {
  builderErrorResponses,
  genericJsonObject,
  jsonSuccess,
  usageDateRangeQueryParams,
} from "@/lib/openapi/routes/shared";
import { OPENAPI_TAGS } from "@/lib/openapi/tags";
import { z } from "@/lib/openapi/zod";

const clientId = PublicClientIdPathParamSchema;
const externalUserId = ExternalUserIdParamSchema;

/** 502/503 shape from `walletUpstreamErrorResponse` (`{ error: string }`). */
const walletUpstreamErrorResponses = {
  502: {
    description: "Billing provider request failed",
    content: { "application/json": { schema: OAuthErrorSchema } },
  },
  503: {
    description: "Billing is not available right now",
    content: { "application/json": { schema: OAuthErrorSchema } },
  },
} as const;

function appPath(suffix: string) {
  return `/api/v1/apps/{clientId}${suffix}`;
}

function builderAppPath(suffix: string) {
  return `/api/v1/builder/apps/{clientId}${suffix}`;
}

function userPath(suffix: string) {
  return `/api/v1/apps/{clientId}/users/{externalUserId}${suffix}`;
}

const m2mSecurity: Array<Record<string, string[]>> = [{ m2mBasic: [] }];

const ownerBillingConfirmBody = z
  .object({
    confirm: z.literal(true).openapi({
      description: "Must be true to perform the mutation.",
    }),
  })
  .openapi("OwnerBillingConfirmBody");

const ownerBillingSubscriptionPutBody = z
  .object({
    planKey: z.string().min(1).openapi({
      description: "Owner Paid plan key to upgrade or switch to.",
    }),
    confirm: z.literal(true).openapi({
      description: "Must be true to perform the mutation.",
    }),
  })
  .openapi("OwnerBillingSubscriptionPutBody");

const ownerPaymentMethodSetupBody = z
  .object({
    successUrl: z.url().optional(),
    cancelUrl: z.url().optional(),
  })
  .openapi("OwnerPaymentMethodSetupBody");

const ownerPaymentMethodIdBody = z
  .object({
    paymentMethodId: z.string().min(1).openapi({
      description:
        "Stripe payment method id. Also accepted as query `id` on PATCH/DELETE.",
    }),
  })
  .openapi("OwnerPaymentMethodIdBody");

type MetadataRoute = [
  method: "get" | "post" | "put" | "patch" | "delete",
  path: string,
  tag: string,
  summary: string,
  options?: {
    includeExternalUserId?: boolean;
    /** Also document 201 Created (upsert/create handlers). */
    created?: boolean;
    body?: z.ZodType;
  },
];

function registerMetadataRoutes(routes: MetadataRoute[]): void {
  for (const [method, path, tag, summary, options] of routes) {
    defineRouteMetadata(method, path, {
      tags: [tag],
      summary,
      security: m2mSecurity,
      request: {
        params: options?.includeExternalUserId
          ? z.object({ clientId, externalUserId })
          : z.object({ clientId }),
        ...(options?.body
          ? {
              body: {
                content: {
                  "application/json": { schema: options.body },
                },
              },
            }
          : {}),
      },
      responses: {
        200: jsonSuccess,
        ...(options?.created
          ? {
              201: {
                description: "Created",
                content: jsonSuccess.content,
              },
            }
          : {}),
        ...builderErrorResponses,
      },
    });
  }
}

/**
 * Builder (M2M) OpenAPI metadata only.
 * Dashboard/Internal app CRUD (admins, domains, settings, create/delete app, …)
 * is intentionally not registered here.
 */

defineRouteMetadata("get", appPath(""), {
  tags: [OPENAPI_TAGS.app],
  summary: "Get app (integrator view)",
  description: "Returns the app record visible to the authenticated M2M client.",
  security: m2mSecurity,
  request: { params: z.object({ clientId }) },
  responses: {
    200: { description: "App", content: { "application/json": { schema: genericJsonObject } } },
    ...builderErrorResponses,
  },
});

registerMetadataRoutes([
  ["get", appPath("/users"), OPENAPI_TAGS.users, "List provisioned users"],
  ["post", appPath("/users"), OPENAPI_TAGS.users, "Upsert provisioned user", { created: true }],
  ["put", appPath("/users"), OPENAPI_TAGS.users, "Update provisioned user"],
  ["delete", appPath("/users"), OPENAPI_TAGS.users, "Deactivate provisioned user"],
  ["get", userPath("/keys"), OPENAPI_TAGS.users, "List user API keys", { includeExternalUserId: true }],
  [
    "post",
    userPath("/keys"),
    OPENAPI_TAGS.users,
    "Create user API key",
    { includeExternalUserId: true, created: true },
  ],
  ["delete", userPath("/keys"), OPENAPI_TAGS.users, "Revoke user API key", { includeExternalUserId: true }],
  ["get", userPath("/allowances"), OPENAPI_TAGS.users, "Read customer credit balance", { includeExternalUserId: true }],
  ["post", userPath("/allowances"), OPENAPI_TAGS.users, "Grant user allowance", { includeExternalUserId: true }],
  ["get", userPath("/subscription"), OPENAPI_TAGS.users, "Get user subscription", { includeExternalUserId: true }],
  [
    "get",
    userPath("/invoices"),
    OPENAPI_TAGS.billing,
    "List end-user invoices",
    { includeExternalUserId: true },
  ],
  [
    "get",
    userPath("/payment-methods"),
    OPENAPI_TAGS.billing,
    "List end-user payment methods",
    { includeExternalUserId: true },
  ],
  [
    "post",
    userPath("/payment-methods"),
    OPENAPI_TAGS.billing,
    "Start end-user payment-method setup",
    { includeExternalUserId: true, body: ownerPaymentMethodSetupBody },
  ],
]);

defineRouteMetadata("put", userPath("/clearinghouse-route"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Register end-user clearinghouse route",
  description:
    "M2M Basic only. Registers (or replaces) the pre-provisioned M4 allocation this end user's " +
    "prepaid top-ups fund on one Stripe plane. The tenant is the app's admin-bound M4 tenant for " +
    "that plane (409 when the plane is unbound). M4 must confirm the actor holds `allocation_id` and it is not revoked " +
    "(422 otherwise). A replacement affects only payments created afterwards.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId, externalUserId }),
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              livemode: z.boolean().openapi({ description: "Stripe plane the route applies to." }),
              actor_id: z.string().min(1).openapi({ description: "M4 actor id in the app's tenant." }),
              allocation_id: z
                .string()
                .min(1)
                .openapi({ description: "The actor's pre-provisioned (zero-amount) allocation." }),
            })
            .openapi("ClearinghouseRouteBody"),
        },
      },
    },
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    409: {
      description: "Plane not bound to an M4 tenant, or allocation already routes another payer",
      content: { "application/json": { schema: OAuthErrorSchema } },
    },
    422: {
      description: "Actor does not hold the allocation, or it is revoked",
      content: { "application/json": { schema: OAuthErrorSchema } },
    },
    503: {
      description: "M4 clearinghouse unavailable",
      content: { "application/json": { schema: OAuthErrorSchema } },
    },
  },
});

defineRouteMetadata("get", userPath("/invoices/{invoiceId}/hosted-url"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Get end-user invoice hosted URL",
  security: m2mSecurity,
  request: {
    params: z.object({
      clientId,
      externalUserId,
      invoiceId: z.string().min(1).openapi({
        param: { name: "invoiceId", in: "path" },
        description: "OpenMeter invoice id.",
      }),
    }),
  },
  responses: { 200: jsonSuccess, ...builderErrorResponses },
});

const usageQueryParams = z.object({
  ...usageDateRangeQueryParams,
  groupBy: z
    .enum(["none", "user", "pipeline_model", "daily_pipeline", "manifest"])
    .optional()
    .openapi({
      param: { name: "groupBy", in: "query" },
      description:
        "Aggregation mode (default none). `daily_pipeline` requires `userId`. " +
        "`manifest` is 400 `unsupported_for_job_usage` for an app read from job events.",
    }),
  userId: z
    .string()
    .min(1)
    .optional()
    .openapi({
      param: { name: "userId", in: "query" },
      description: "Filter to one usage subject / internal user id.",
    }),
});

// Usage (canonical Builder mount)
defineRouteMetadata("get", builderAppPath("/usage"), {
  tags: [OPENAPI_TAGS.usage],
  summary: "Usage summary",
  description:
    "M2M Basic only. Optional `startDate` / `endDate` / `groupBy` / `userId` / retail include flags. " +
    "`source` says which meters were read: `openmeter` (signed tickets) or, for an M4 app, `job_events`, " +
    "whose totals and rows also carry `inputTokens`, `outputTokens` and `deliveredMs`.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    query: usageQueryParams,
  },
  responses: { 200: jsonSuccess, ...builderErrorResponses },
});
defineRouteMetadata("get", builderAppPath("/usage/balance"), {
  tags: [OPENAPI_TAGS.usage],
  summary: "Usage balance",
  description:
    "M2M Basic only. Requires `externalUserId`. `remainingUsdMicros` is the " +
    "plan included-usage discount. `spendableUsdMicros` adds prepaid credits. " +
    "`source` says where the money is held. For an app whose balance authority is `m4`, `source` is `clearinghouse` and the figures are the payer's allocation: `balanceUsdMicros`, `remainingUsdMicros` and `spendableUsdMicros` are what is available (floored), `lifetimeGrantedUsdMicros` and `consumedUsdMicros` what was granted and spent (null when unknown), with `asOf` and `allocationStatus`. 503 `balance_unavailable` when the clearinghouse cannot be read: unknown, never zero.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    query: z.object({
      externalUserId: z
        .string()
        .min(1)
        .openapi({
          param: { name: "externalUserId", in: "query" },
          description: "Integrator-defined stable user id.",
        }),
    }),
  },
  responses: { 200: jsonSuccess, ...builderErrorResponses },
});

registerMetadataRoutes([
  ["get", appPath("/billing"), OPENAPI_TAGS.billing, "Billing profile"],
  ["post", appPath("/billing/checkout"), OPENAPI_TAGS.billing, "Create billing checkout"],
  [
    "get",
    appPath("/billing/tiers"),
    OPENAPI_TAGS.billing,
    "List Owner Paid tiers",
  ],
  [
    "get",
    appPath("/billing/subscription"),
    OPENAPI_TAGS.billing,
    "Owner subscription switching status",
  ],
  [
    "put",
    appPath("/billing/subscription"),
    OPENAPI_TAGS.billing,
    "Upgrade or change Owner Paid plan",
    { body: ownerBillingSubscriptionPutBody },
  ],
  [
    "delete",
    appPath("/billing/subscription"),
    OPENAPI_TAGS.billing,
    "Schedule Starter downgrade",
    { body: ownerBillingConfirmBody },
  ],
  [
    "delete",
    appPath("/billing/subscription/pending-change"),
    OPENAPI_TAGS.billing,
    "Cancel pending Starter downgrade",
    { body: ownerBillingConfirmBody },
  ],
  [
    "get",
    appPath("/billing/payment-methods"),
    OPENAPI_TAGS.billing,
    "List owner payment methods",
  ],
  [
    "post",
    appPath("/billing/payment-methods"),
    OPENAPI_TAGS.billing,
    "Start owner payment-method setup",
    { body: ownerPaymentMethodSetupBody },
  ],
  [
    "patch",
    appPath("/billing/payment-methods"),
    OPENAPI_TAGS.billing,
    "Set default owner payment method",
    { body: ownerPaymentMethodIdBody },
  ],
  [
    "delete",
    appPath("/billing/payment-methods"),
    OPENAPI_TAGS.billing,
    "Unlink owner payment method",
    { body: ownerPaymentMethodIdBody },
  ],
  ["get", appPath("/plans"), OPENAPI_TAGS.billing, "List plans"],
  ["get", appPath("/discovery-profiles"), OPENAPI_TAGS.discovery, "List discovery profiles"],
]);

defineRouteMetadata("get", appPath("/billing/state"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Get billing state",
  description:
    "M2M Basic only. Canonical spend posture for a subject: `status` " +
    "(active | overage | at_risk | blocked), `canSpend`, a `reason` when " +
    "blocked, the funding ladder (prepaid credits, included plan usage, " +
    "overage ceiling and unbilled debt), and how collection happens. " +
    "Merchant apps require `externalUserId`; owner rollup apps may pass one " +
    "to scope unbilled debt to a single subject.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    query: z.object({
      externalUserId: z
        .string()
        .optional()
        .openapi({ param: { name: "externalUserId", in: "query" } }),
    }),
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("post", appPath("/billing/collect"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Collect unbilled usage now",
  description:
    "M2M Basic only. Raises an invoice for the subject's unbilled usage " +
    "instead of waiting for the automatic trigger or the daily collection " +
    "sweep. Idempotent within a short cooldown: repeat calls return " +
    "`rate_limited` with the current state rather than duplicate invoices. " +
    "Debt below the minimum charge returns `skipped`. Responds with " +
    "`outcome`, `invoiceIds` and the refreshed `billingState`.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            externalUserId: z.string().optional().openapi({
              description:
                "Subject to collect for. Required for merchant apps.",
            }),
          }),
        },
      },
      required: false,
    },
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});

// Owner prepaid wallet (threshold-only Pay-Per-Use, issue #398).
defineRouteMetadata("get", appPath("/billing/wallet"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Owner prepaid wallet summary",
  description:
    "M2M Basic only. Prepaid credit balance, default payment-method status, " +
    "the embedded `billingState`, merchant auto-top-up prefs when " +
    "`externalUserId` is set, and all active Pay-Per-Use plans with " +
    "resolved settlement behavior (credits first, then auto-debit at the " +
    "threshold).",
  security: m2mSecurity,
  request: { params: z.object({ clientId }) },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("patch", appPath("/billing/wallet"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Set merchant auto top-up prefs",
  description:
    "M2M Basic only. Merchant end-users: enable optional off-session prepaid " +
    "reload when live spendable hits $0. Body: `externalUserId`, `enabled`, " +
    "optional `amountUsd` ($1–$10,000; default $10). Requires a default card. " +
    "Owner-rollup apps return 409.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            externalUserId: z.string().min(1).openapi({
              description: "App end-user id (required in merchant mode).",
            }),
            enabled: z.boolean().openapi({
              description: "Charge the saved card when live credit hits $0.",
            }),
            amountUsd: z.union([z.string(), z.number()]).optional().openapi({
              description: "Reload amount in USD, e.g. `10` or `\"25.00\"`.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("post", appPath("/billing/wallet/top-up"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Create balance top-up checkout",
  description:
    "M2M Basic only. Creates a Stripe Checkout (payment mode) session that credits the " +
    "owner's prepaid balance on completion. Body: `amountUsd` ($1–$10,000), optional " +
    "`successUrl` / `cancelUrl` (https, or http for localhost).",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            amountUsd: z.union([z.string(), z.number()]).openapi({
              description: "Top-up amount in USD, e.g. `25` or `\"25.00\"`.",
            }),
            successUrl: z.string().optional().openapi({
              description: "Redirect after a paid Checkout (https or localhost).",
            }),
            cancelUrl: z.string().optional().openapi({
              description: "Redirect after a cancelled Checkout (https or localhost).",
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("get", appPath("/billing/wallet/invoices"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "List owner wallet invoices",
  description:
    "M2M Basic only. Past platform invoices for the app owner, newest first. " +
    "Query: `page` (default 1), `pageSize` (default 20, max 100).",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    query: z.object({
      page: z.string().optional().openapi({ param: { name: "page", in: "query" } }),
      pageSize: z
        .string()
        .optional()
        .openapi({ param: { name: "pageSize", in: "query" } }),
    }),
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("get", appPath("/billing/wallet/payment-methods"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "List owner payment methods",
  description:
    "M2M Basic only. Payment methods on file for the app owner, with the default flagged.",
  security: m2mSecurity,
  request: { params: z.object({ clientId }) },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});
defineRouteMetadata("post", appPath("/billing/wallet/payment-methods"), {
  tags: [OPENAPI_TAGS.billing],
  summary: "Add owner payment method",
  description:
    "M2M Basic only. Creates a Stripe Checkout (setup mode) session to save a new default " +
    "payment method for auto-debit. Body: optional `successUrl` / `cancelUrl`.",
  security: m2mSecurity,
  request: {
    params: z.object({ clientId }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            successUrl: z.string().optional().openapi({
              description: "Redirect after Checkout completes.",
            }),
            cancelUrl: z.string().optional().openapi({
              description: "Redirect after Checkout is cancelled.",
            }),
          }),
        },
      },
      required: false,
    },
  },
  responses: {
    200: jsonSuccess,
    ...builderErrorResponses,
    ...walletUpstreamErrorResponses,
  },
});

defineRouteMetadata("get", "/api/v1/apps/{clientId}/discovery-profiles/{profileId}", {
  tags: [OPENAPI_TAGS.discovery],
  summary: "Get discovery profile",
  security: m2mSecurity,
  request: {
    params: z.object({
      clientId,
      profileId: z.string().openapi({ param: { name: "profileId", in: "path" } }),
    }),
  },
  responses: {
    200: jsonSuccess,
    404: { description: "Not found" },
  },
});

registerMetadataRoutes([
  ["get", appPath("/manifest"), OPENAPI_TAGS.discovery, "App manifest"],
]);
