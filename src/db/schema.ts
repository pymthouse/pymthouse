import {
  pgTable,
  pgView,
  text,
  integer,
  real,
  bigint,
  boolean,
  timestamp,
  primaryKey,
  uniqueIndex,
  index,
  jsonb,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { DiscoveryPolicy } from "@/lib/discovery-plans";

// Admin/operator/developer accounts (OAuth or wallet login)
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email"),
  name: text("name"),
  oauthProvider: text("oauth_provider").notNull(), // google | github | bootstrap | turnkey-wallet
  oauthSubject: text("oauth_subject").notNull(),
  role: text("role").notNull().default("developer"), // admin | operator | developer
  walletAddress: text("wallet_address"),
  turnkeyUserId: text("turnkey_user_id").unique(),
  /** Onboarding persona: explorer | builder. Null until the user picks a path. */
  persona: text("persona"),
  /** ISO timestamp when onboarding finished (Explorer join or Builder app create). */
  onboardingCompletedAt: text("onboarding_completed_at"),
  /**
   * Saved IANA timezone override for usage views. Null means "use the
   * browser's timezone" (the `pmth_browser_tz` cookie).
   */
  timezone: text("timezone"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// Bearer tokens -- can be scoped to an admin user or an end user
export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => users.id),
  endUserId: text("end_user_id").references(() => endUsers.id),
  appId: text("app_id"), // developer app this token belongs to (nullable)
  label: text("label"),
  tokenHash: text("token_hash").notNull().unique(),
  scopes: text("scopes").notNull().default("sign:job"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// Single shared go-livepeer remote signer for the clearinghouse (`id === "default"`).
// `client_id` is legacy (per-app signer rows); unused — scale with multiple replicas behind one URL.
export const signerConfig = pgTable("signer_config", {
  id: text("id").primaryKey().default("default"),
  clientId: text("client_id").references(() => developerApps.id),
  name: text("name").notNull().default("pymthouse signer"),
  signerUrl: text("signer_url"),
  signerApiKey: text("signer_api_key"),
  ethAddress: text("eth_address"), // read from go-livepeer /status
  ethAcctAddr: text("eth_acct_addr"), // configured eth account to pass at start
  network: text("network").notNull().default("arbitrum-one-mainnet"),
  ethRpcUrl: text("eth_rpc_url").notNull().default("https://arb1.arbitrum.io/rpc"),
  signerPort: integer("signer_port").notNull().default(8081),
  status: text("status").notNull().default("stopped"), // running | stopped | error
  depositWei: text("deposit_wei").default("0"),
  reserveWei: text("reserve_wei").default("0"),
  defaultCutPercent: real("default_cut_percent").notNull().default(15.0),
  billingMode: text("billing_mode").notNull().default("delegated"), // prepay | delegated
  remoteDiscovery: integer("remote_discovery").notNull().default(0), // 0=false, 1=true
  orchWebhookUrl: text("orch_webhook_url"), // required when remoteDiscovery
  liveAICapReportInterval: text("live_ai_cap_report_interval"), // e.g. 5m, 10s; required when remoteDiscovery
  lastStartedAt: text("last_started_at"),
  lastError: text("last_error"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// End users -- the actual multi-user entities (Turnkey embedded wallets, credits, usage)
export const endUsers = pgTable(
  "end_users",
  {
    id: text("id").primaryKey(),
    appId: text("app_id"),
    externalUserId: text("external_user_id"), // platform's user sub claim for token exchange mapping
    name: text("name"),
    email: text("email"),
    turnkeyUserId: text("turnkey_user_id").unique(),
    walletAddress: text("wallet_address"),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_end_users_app_external")
      .on(t.appId, t.externalUserId)
      .where(sql`${t.appId} IS NOT NULL AND ${t.externalUserId} IS NOT NULL`),
  ],
);

export const streamSessions = pgTable("stream_sessions", {
  id: text("id").primaryKey(),
  endUserId: text("end_user_id").references(() => endUsers.id),
  appId: text("app_id"), // developer app attribution
  bearerTokenHash: text("bearer_token_hash"),
  manifestId: text("manifest_id").notNull(),
  orchestratorAddress: text("orchestrator_address"),
  /** Successful generate-live-payment calls recorded for this session (deduped per usage row). */
  signerPaymentCount: integer("signer_payment_count").notNull().default(0),
  totalFeeWei: text("total_fee_wei").notNull().default("0"),
  pricePerUnit: text("price_per_unit"),
  pixelsPerUnit: text("pixels_per_unit"),
  status: text("status").notNull().default("active"),
  startedAt: text("started_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  lastPaymentAt: text("last_payment_at"),
  endedAt: text("ended_at"),
});

export const transactions = pgTable(
  "transactions",
  {
    id: text("id").primaryKey(),
    endUserId: text("end_user_id").references(() => endUsers.id),
    appId: text("app_id"),
    clientId: text("client_id").references(() => developerApps.id),
    streamSessionId: text("stream_session_id").references(() => streamSessions.id),
    type: text("type").notNull(), // prepay_credit | usage | payout | refund
    amountWei: text("amount_wei").notNull(),
    platformCutPercent: real("platform_cut_percent"),
    platformCutWei: text("platform_cut_wei"),
    txHash: text("tx_hash"),
    status: text("status").notNull().default("pending"), // pending | confirmed | failed
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    // --- Trusted pipeline/model attribution (added by billing oracle migration) ---
    /** Validated pipeline id for the signed job. */
    pipeline: text("pipeline"),
    /** Validated model id for the signed job. */
    modelId: text("model_id"),
    /** pymthouse_gateway | python_gateway | direct_api */
    attributionSource: text("attribution_source"),
    /** Opaque job/request id from the gateway. */
    gatewayRequestId: text("gateway_request_id"),
    /** metadata version string from python-gateway envelope. */
    paymentMetadataVersion: text("payment_metadata_version"),
    /** SHA-256 of { pipeline, modelId, orchAddress, priceWeiPerUnit, pixelsPerUnit }. */
    pipelineModelConstraintHash: text("pipeline_model_constraint_hash"),
    /** Negotiated (ticket) wei per unit for the constraint hash; same as signed when matched. */
    advertisedPriceWeiPerUnit: text("advertised_price_wei_per_unit"),
    advertisedPixelsPerUnit: text("advertised_pixels_per_unit"),
    /** Decoded from the ticket signing request. */
    signedPriceWeiPerUnit: text("signed_price_wei_per_unit"),
    signedPixelsPerUnit: text("signed_pixels_per_unit"),
    /** matched (constraint present) | missing_constraint | legacy rows may have pricing_unavailable | unknown_pipeline_model | price_mismatch */
    priceValidationStatus: text("price_validation_status"),
    priceValidationReason: text("price_validation_reason"),
    // --- ETH/USD oracle snapshot at signing time ---
    ethUsdPrice: text("eth_usd_price"),
    ethUsdSource: text("eth_usd_source"),
    ethUsdObservedAt: text("eth_usd_observed_at"),
    /** networkFeeUsdMicros = amountWei / 1e18 * ethUsdPrice * 1e6, stored as integer string. */
    networkFeeUsdMicros: text("network_fee_usd_micros"),
    ownerPlatformFeeWei: text("owner_platform_fee_wei"),
    ownerPlatformFeeUsdMicros: text("owner_platform_fee_usd_micros"),
    /** ownerChargeWei = amountWei + platformCutWei */
    ownerChargeWei: text("owner_charge_wei"),
    ownerChargeUsdMicros: text("owner_charge_usd_micros"),
  },
  (t) => [
    index("transactions_usage_confirmed_stream_session_created_at_idx")
      .on(t.streamSessionId, t.createdAt)
      .where(
        sql`${t.type} = 'usage' AND ${t.status} = 'confirmed' AND ${t.streamSessionId} IS NOT NULL`,
      ),
  ],
);

/** Matches `drizzle/0004_active_streams_view.sql` — stream sessions with usage tx in the last 5 minutes. */
export const activeStreamIdsByRecentPayment = pgView("active_stream_ids_by_recent_payment", {
  id: text("id"),
}).as(
  sql`SELECT DISTINCT "stream_session_id" AS "id" FROM "transactions" WHERE "type" = 'usage' AND "status" = 'confirmed' AND "stream_session_id" IS NOT NULL AND "created_at"::timestamptz > NOW() - INTERVAL '5 minutes'`,
);

// ============================================
// OIDC Provider Tables
// ============================================

// RS256 signing keys for OIDC id_tokens and access_tokens
export const oidcSigningKeys = pgTable("oidc_signing_keys", {
  id: text("id").primaryKey(),
  kid: text("kid").notNull().unique(), // Key ID for JWKS
  algorithm: text("algorithm").notNull().default("RS256"),
  publicKeyPem: text("public_key_pem").notNull(),
  privateKeyPem: text("private_key_pem").notNull(),
  active: integer("active").notNull().default(1), // 1 = active, 0 = rotated
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  rotatedAt: text("rotated_at"),
});

// OIDC client registrations for developer applications
export const oidcClients = pgTable("oidc_clients", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().unique(),
  clientSecretHash: text("client_secret_hash"), // null for public clients
  displayName: text("display_name").notNull(),
  redirectUris: text("redirect_uris").notNull(), // JSON array of allowed URIs
  allowedScopes: text("allowed_scopes").notNull().default("openid profile email"),
  grantTypes: text("grant_types").notNull().default("authorization_code,refresh_token"), // comma-separated
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"), // none | client_secret_post | client_secret_basic
  postLogoutRedirectUris: text("post_logout_redirect_uris"), // JSON array
  /** When true, device flow may redirect once to `initiate_login_uri` (OIDC third-party login). Default off. */
  deviceThirdPartyInitiateLogin: integer("device_third_party_initiate_login").notNull().default(0),
  initiateLoginUri: text("initiate_login_uri"),
  logoUri: text("logo_uri"),
  policyUri: text("policy_uri"),
  tosUri: text("tos_uri"),
  clientUri: text("client_uri"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// ============================================
// Developer App Tables
// ============================================

export const developerApps = pgTable("developer_apps", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id),
  oidcClientId: text("oidc_client_id").references(() => oidcClients.id),
  /** Confidential sibling used for Builder API + device approval (RFC 8693); public interactive client stays in oidcClientId. */
  m2mOidcClientId: text("m2m_oidc_client_id").references(() => oidcClients.id),
  /** Confidential web RP sibling (authorization_code + secret + redirects); public interactive client stays in oidcClientId. */
  webOidcClientId: text("web_oidc_client_id").references(() => oidcClients.id),
  name: text("name").notNull(),
  subtitle: text("subtitle"), // 30 char max
  description: text("description"),
  category: text("category"),
  logoLightUrl: text("logo_light_url"),
  logoDarkUrl: text("logo_dark_url"),
  developerName: text("developer_name"),
  websiteUrl: text("website_url"),
  supportUrl: text("support_url"),
  privacyPolicyUrl: text("privacy_policy_url"),
  tosUrl: text("tos_url"),
  demoRecordingUrl: text("demo_recording_url"),
  linksToPurchases: integer("links_to_purchases").notNull().default(0),
  status: text("status").notNull().default("approved"), // approved (live on create); legacy: draft | submitted | in_review | rejected
  reviewerNotes: text("reviewer_notes"),
  reviewedBy: text("reviewed_by").references(() => users.id),
  reviewedAt: text("reviewed_at"),
  submittedAt: text("submitted_at"),
  pendingScopes: text("pending_scopes"),
  pendingGrantTypes: text("pending_grant_types"),
  pendingRevisionSubmittedAt: text("pending_revision_submitted_at"),
  brandingMode: text("branding_mode").notNull().default("blackLabel"), // blackLabel | whiteLabel
  customLoginEnabled: integer("custom_login_enabled").notNull().default(0), // 0=false, 1=true
  customLoginDomain: text("custom_login_domain"), // e.g., login.daydream.live
  customDomainVerifiedAt: text("custom_domain_verified_at"), // ISO timestamp when domain was verified
  customDomainVerificationToken: text("custom_domain_verification_token"), // DNS TXT record value for verification
  customIssuerEnabled: integer("custom_issuer_enabled").notNull().default(0), // 0=false, reserved for future
  customIssuerUrl: text("custom_issuer_url"), // reserved for future per-tenant issuer
  brandingPrimaryColor: text("branding_primary_color"), // hex color e.g., #10b981
  brandingLogoUrl: text("branding_logo_url"), // override logo for hosted login
  brandingSupportEmail: text("branding_support_email"), // custom support email for branded login
  /** Public JWKS URL for RFC 8693 (Pattern B); use production host, not loopback. */
  jwksUri: text("jwks_uri"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  publishedAt: text("published_at"),
  /** 1 = show on homepage featured strip (admin-curated); 0 = not featured */
  marketplaceFeatured: integer("marketplace_featured").notNull().default(0),
  /**
   * 1 = platform-wide default app for Explorers (usage/keys only).
   * Config is platform-admin only; at most one row may be 1.
   */
  isPlatformDefault: integer("is_platform_default").notNull().default(0),
  /** M4 tenant (= grant id) live-plane prepaid payments fund. Admin-set. */
  m4TenantIdLive: text("m4_tenant_id_live"),
  /** M4 tenant (= grant id) sandbox-plane prepaid payments fund. Admin-set. */
  m4TenantIdSandbox: text("m4_tenant_id_sandbox"),
  /** `openmeter` (default) or `m4`; read through getAppBalanceAuthority. */
  balanceAuthority: text("balance_authority").$type<BalanceAuthority>().notNull().default("openmeter"),
});

/** Which ledger holds an app's prepaid balance (`developer_apps.balance_authority`). */
export type BalanceAuthority = "openmeter" | "m4";

/**
 * The M4 tenant (= grant) of each app, per Stripe plane (docs/adr-app-tenants.md). The app's owner
 * operates it, and the allocations of the app's users live under it. An owner's own usage is paid from
 * their builder allocation in the platform default app's tenant. Created on the app's first M4 need for
 * a plane. `router_registered_at` is set once the worker of the app's owner serves it.
 */
export const appClearinghouseTenants = pgTable("app_clearinghouse_tenants", {
  appId: text("app_id").notNull().references(() => developerApps.id),
  livemode: boolean("livemode").notNull(),
  tenantId: text("tenant_id").notNull(),
  routerRegisteredAt: timestamp("router_registered_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.appId, t.livemode] }),
  uniqueIndex("app_ch_tenant_id").on(t.tenantId),
]);

/**
 * Superseded by `appClearinghouseTenants` (migration 0058, which backfilled it). Unread; dropped
 * one release after 0058 is live in production.
 */
export const ownerClearinghouseTenants = pgTable("owner_clearinghouse_tenants", {
  ownerId: text("owner_id").notNull().references(() => users.id),
  livemode: boolean("livemode").notNull(),
  tenantId: text("tenant_id").notNull(),
  routerRegisteredAt: timestamp("router_registered_at", { withTimezone: true }),
  /** The owner's own allocation (actor `owner-{users.id}`), allotted through the router. */
  ownerAllocationId: text("owner_allocation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.ownerId, t.livemode] }),
  uniqueIndex("owner_ch_tenant_id").on(t.tenantId),
]);

/**
 * Where a payer's prepaid USD lands in the M4 clearinghouse, per Stripe plane.
 * End users name a pre-provisioned allocation; owner wallets (`owner:<users.id>`)
 * fund the app's tenant grant only. Migration 0055 enforces both shapes.
 */
export const clearinghousePaymentRoutes = pgTable("clearinghouse_payment_routes", {
  appId: text("app_id").notNull().references(() => developerApps.id),
  payerId: text("payer_id").notNull(),
  livemode: boolean("livemode").notNull(),
  tenantId: text("tenant_id").notNull(),
  actorId: text("actor_id"),
  allocationId: text("allocation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.appId, t.payerId, t.livemode] }),
  uniqueIndex("ch_route_plane_allocation")
    .on(t.livemode, t.allocationId)
    .where(sql`${t.allocationId} IS NOT NULL`),
]);

/** One durable receipt per captured PaymentIntent; see src/lib/clearinghouse/prepaid-credit.ts. */
export const clearinghousePrepaidReceipts = pgTable("clearinghouse_prepaid_receipts", {
  livemode: boolean("livemode").notNull(),
  /** Connected account (`acct_…`) that took the payment, or `platform`. */
  stripeAccountId: text("stripe_account_id").notNull(),
  paymentIntentId: text("payment_intent_id").notNull(),
  /** Null once the app is deleted, or when the payment arrived after it was. */
  appId: text("app_id").references(() => developerApps.id, { onDelete: "set null" }),
  clientId: text("client_id").notNull(),
  payerId: text("payer_id").notNull(),
  purpose: text("purpose").notNull(),
  tenantId: text("tenant_id").notNull(),
  actorId: text("actor_id"),
  allocationId: text("allocation_id"),
  amountUsdMicros: bigint("amount_usd_micros", { mode: "bigint" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  state: text("state").notNull().default("received"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  grantAppliedAt: timestamp("grant_applied_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.livemode, t.stripeAccountId, t.paymentIntentId] }),
  index("ch_receipts_due").on(t.state, t.nextAttemptAt),
]);

// Provider-managed application users for the MVP runtime path.
export const appUsers = pgTable(
  "app_users",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    externalUserId: text("external_user_id").notNull(),
    email: text("email"),
    depositWalletAddress: text("deposit_wallet_address"),
    status: text("status").notNull().default("active"),
    role: text("role").notNull().default("user"),
    /** Off-session prepaid reload when live spendable hits $0. Merchant end-users. */
    autoTopUpEnabled: boolean("auto_top_up_enabled").notNull().default(false),
    /** Reload amount in USD micros; null falls back to $10 when enabling. */
    autoTopUpUsdMicros: text("auto_top_up_usd_micros"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_app_users_client_external").on(t.clientId, t.externalUserId),
  ],
);

export const providerAdmins = pgTable(
  "provider_admins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    role: text("role").notNull().default("admin"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex("idx_provider_admins_user_client").on(t.userId, t.clientId)],
);

/** Reusable app-scoped discovery defaults for orchestrator leaderboard (no pricing). */
export const discoveryProfiles = pgTable(
  "discovery_profiles",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    name: text("name").notNull(),
    policy: jsonb("policy").$type<DiscoveryPolicy | null>(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex("idx_discovery_profiles_client_name").on(t.clientId, t.name)],
);

export const discoveryProfileBundles = pgTable(
  "discovery_profile_bundles",
  {
    id: text("id").primaryKey(),
    profileId: text("profile_id")
      .notNull()
      .references(() => discoveryProfiles.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    pipeline: text("pipeline").notNull(),
    modelId: text("model_id").notNull(),
    discoveryPolicy: jsonb("discovery_policy").$type<DiscoveryPolicy | null>(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_discovery_profile_bundles_unique").on(
      t.profileId,
      t.pipeline,
      t.modelId,
    ),
  ],
);

export const plans = pgTable(
  "plans",
  {
    id: text("id").primaryKey(),
    /**
     * Owning app, or NULL for a platform-scoped plan (the Owner Starter that
     * developers subscribe to PymtHouse on). Platform plans belong to no app,
     * so before this was nullable owner subscriptions had to borrow the
     * requesting app's Starter row. See docs/adr-owner-vs-app-billing.md.
     */
    clientId: text("client_id").references(() => developerApps.id),
    name: text("name").notNull(),
    type: text("type").notNull().default("free"),
    priceAmount: text("price_amount").notNull().default("0"),
    priceCurrency: text("price_currency").notNull().default("USD"),
    /**
     * draft | active | phase_out
     * phase_out: existing subscribers keep working; new subscribe/change-to blocked.
     * Starter default (`is_starter_default`): `draft` disables auto-enrollment
     * and new subscribe/change-to; existing Starter subscribers keep working.
     */
    status: text("status").notNull().default("draft"),
    /** ISO timestamp when forced migration should complete (typically next cycle). */
    phaseOutAt: text("phase_out_at"),
    /** Suggested replacement plan id when status is phase_out. */
    replacementPlanId: text("replacement_plan_id"),
    /** Pixel-unit quota included per billing cycle (legacy; optional). */
    includedUnits: bigint("included_units", { mode: "bigint" }),
    /** Retail USD per network USD-micro for plan-level usage (decimal string). */
    overageRateUsd: text("overage_rate_usd"),
    /** USD usage allowance included per billing cycle, in micros (1 USD = 1 000 000). */
    includedUsdMicros: text("included_usd_micros"),
    /** Billing period length: daily | weekly | monthly (maps to OpenMeter P1D/P1W/P1M). */
    billingCycle: text("billing_cycle").notNull().default("monthly"),
    /**
     * Pay-Per-Use (`type = "usage"`) only: invoice/charge when accrued usage
     * reaches this many USD micros — credits first, then auto-debit (#398).
     * The stored billingCycle stays a nominal internal cycle for OpenMeter's
     * required billingCadence; it is never the primary charge trigger.
     */
    chargeThresholdUsdMicros: text("charge_threshold_usd_micros"),
    discoveryProfileId: text("discovery_profile_id").references(() => discoveryProfiles.id, {
      onDelete: "set null",
    }),
    /** Exactly one per client: catalog-wide network pricing. */
    isNetworkDefault: boolean("is_network_default").notNull().default(false),
    /** Exactly one per client: free-tier OpenMeter subscription with included usage allowance. */
    isStarterDefault: boolean("is_starter_default").notNull().default(false),
    openmeterPlanId: text("openmeter_plan_id"),
    openmeterPlanVersion: integer("openmeter_plan_version"),
    lastSyncedAt: text("last_synced_at"),
    syncError: text("sync_error"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_plans_client_name").on(t.clientId, t.name),
    uniqueIndex("idx_plans_network_default_per_client")
      .on(t.clientId)
      .where(sql`${t.isNetworkDefault} = true`),
    uniqueIndex("idx_plans_starter_default_per_client")
      .on(t.clientId)
      .where(sql`${t.isStarterDefault} = true`),
  ],
);

export const planCapabilityBundles = pgTable(
  "plan_capability_bundles",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    pipeline: text("pipeline").notNull(),
    modelId: text("model_id").notNull(),
    slaTargetP95Ms: integer("sla_target_p95_ms"),
    maxPricePerUnit: text("max_price_per_unit"),
    /** Retail USD per network USD-micro for this pipeline/model (decimal string). */
    retailRateUsd: text("retail_rate_usd"),
    /** Compact OpenMeter feature key (<= 64 chars) for rate cards. */
    openmeterFeatureKey: text("openmeter_feature_key"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_plan_capability_bundles_unique").on(
      t.planId,
      t.pipeline,
      t.modelId,
    ),
  ],
);

/** Cache of OpenMeter subscription pointers — authoritative state lives in OpenMeter/Konnect. */
export const subscriptions = pgTable("subscriptions", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => users.id),
  /**
   * Owning app, or NULL for the owner's platform subscription. App-scoped
   * queries filter on `eq(clientId, appId)`, which never matches NULL, so
   * platform rows are naturally excluded from them.
   */
  clientId: text("client_id").references(() => developerApps.id),
  planId: text("plan_id")
    .notNull()
    .references(() => plans.id),
  status: text("status").notNull().default("active"),
  currentPeriodStart: timestamp("current_period_start", {
    withTimezone: true,
    mode: "string",
  }),
  currentPeriodEnd: timestamp("current_period_end", {
    withTimezone: true,
    mode: "string",
  }),
  openmeterSubscriptionId: text("openmeter_subscription_id"),
  openmeterCustomerKey: text("openmeter_customer_key"),
  externalUserId: text("external_user_id"),
  stripeCheckoutSessionId: text("stripe_checkout_session_id"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  cancelledAt: text("cancelled_at"),
});

export const apiKeys = pgTable("api_keys", {
  id: text("id").primaryKey(),
  keyHash: text("key_hash").notNull().unique(),
  keyPrefix: text("key_prefix"),
  userId: text("user_id").references(() => users.id),
  appUserId: text("app_user_id").references(() => appUsers.id),
  clientId: text("client_id")
    .notNull()
    .references(() => developerApps.id),
  subscriptionId: text("subscription_id").references(() => subscriptions.id),
  /** OpenMeter/Konnect subscription ULID — authoritative when set. */
  openmeterSubscriptionId: text("openmeter_subscription_id"),
  label: text("label"),
  status: text("status").notNull().default("active"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  revokedAt: text("revoked_at"),
});

/** Per-app OpenMeter backend (hosted default or BYO cloud/self-hosted). */
export const appOpenMeterConfig = pgTable(
  "app_openmeter_config",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    mode: text("mode").notNull().default("pymthouse_hosted"),
    baseUrl: text("base_url"),
    apiKeyEncrypted: text("api_key_encrypted"),
    meterSlug: text("meter_slug").notNull().default("network_fee_usd_micros"),
    trialFeatureKey: text("trial_feature_key").notNull().default("network_spend"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex("idx_app_openmeter_config_client_id").on(t.clientId)],
);

export const appBillingConfig = pgTable(
  "app_billing_config",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    stripeConnectStatus: text("stripe_connect_status").notNull().default("disconnected"),
    openmeterStripeAppId: text("openmeter_stripe_app_id"),
    openmeterBillingProfileId: text("openmeter_billing_profile_id"),
    /** Merchant-plane Custom Invoicing billing profile (never org default). */
    openmeterMerchantBillingProfileId: text("openmeter_merchant_billing_profile_id"),
    defaultCurrency: text("default_currency").notNull().default("USD"),
    checkoutSuccessUrl: text("checkout_success_url"),
    checkoutCancelUrl: text("checkout_cancel_url"),
    /**
     * When true, OpenMeter may create mid-cycle invoices (progressive billing).
     * Synced to the tenant billing profile workflow.invoicing.progressiveBilling.
     */
    progressiveBilling: boolean("progressive_billing").notNull().default(true),
    /**
     * Max unbilled debt (USD micros) allowed while spendable ≤ 0 before
     * mint/signer deny. App-wide; same for all end users. Null reads as
     * DEFAULT_SOFT_NEGATIVE_USD_MICROS ($2), 0 means no ceiling, otherwise
     * at least MIN_SOFT_NEGATIVE_USD_MICROS.
     */
    softNegativeUsdMicros: text("soft_negative_usd_micros"),
    /**
     * Debt level (USD micros) at which the amount-based invoice raise fires.
     * Null derives it from the ceiling: half, capped at $5.
     */
    invoiceLeadUsdMicros: text("invoice_lead_usd_micros"),
    /** Merchant Stripe Connected Account id (`acct_…`). */
    stripeConnectedAccountId: text("stripe_connected_account_id"),
    /**
     * When true, Merchant Connect uses the live platform key.
     * When false (default for new rows), Connect uses STRIPE_SANDBOX_SECRET_KEY.
     * Existing live merchant apps stay true. Switching planes parks the
     * Connected Account in `app_stripe_connect_accounts` and restores the
     * target plane — disconnect only when deliberately dropping a plane.
     */
    stripeLivemode: boolean("stripe_livemode").notNull().default(false),
    /** How the merchant linked: account_link | oauth */
    stripeOnboardingMethod: text("stripe_onboarding_method"),
    stripeChargesEnabled: boolean("stripe_charges_enabled").notNull().default(false),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled").notNull().default(false),
    stripeDetailsSubmitted: boolean("stripe_details_submitted").notNull().default(false),
    /** Platform application fee in basis points (0 = none). */
    applicationFeeBps: integer("application_fee_bps").notNull().default(0),
    /** After hard cutover: refuse OM Stripe checkout fallback. */
    connectPaymentsOnly: boolean("connect_payments_only").notNull().default(false),
    /**
     * owner_rollup — end-user usage rolls to the owner wallet (default).
     * merchant — Builder charges end users via Stripe Connect.
     */
    billingMode: text("billing_mode").notNull().default("owner_rollup"),
    /** Max *active* app_users before provisioning / reactivation is blocked. */
    endUserCap: integer("end_user_cap").notNull().default(10_000),
    /** ISO timestamp of first cost-rail denial notification. */
    activationNotifiedAt: text("activation_notified_at"),
    /**
     * Merchant supplier identity — who is legally selling on this app's invoices.
     * Synced from the Stripe connected account; tax id is developer-supplied.
     */
    /** ISO 3166-1 alpha-2, from the connected account. Immutable at Stripe. */
    supplierCountry: text("supplier_country"),
    /** Registered entity name, or the individual's name for sole traders. */
    supplierName: text("supplier_name"),
    /** individual | company | non_profit | government_entity */
    supplierBusinessType: text("supplier_business_type"),
    supplierAddressLine1: text("supplier_address_line1"),
    supplierAddressLine2: text("supplier_address_line2"),
    supplierAddressCity: text("supplier_address_city"),
    supplierAddressState: text("supplier_address_state"),
    supplierAddressPostalCode: text("supplier_address_postal_code"),
    /** Developer-supplied VAT/tax number — Stripe exposes only a boolean. */
    supplierTaxId: text("supplier_tax_id"),
    /** Stripe reported company.tax_id_provided / vat_id_provided. */
    supplierTaxIdOnFileAtStripe: boolean("supplier_tax_id_on_file_at_stripe")
      .notNull()
      .default(false),
    /** ISO timestamp of the last successful sync from the connected account. */
    supplierSyncedAt: text("supplier_synced_at"),
    connectedAt: text("connected_at"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex("idx_app_billing_config_client_id").on(t.clientId)],
);

/**
 * A merchant profile: one Stripe connected account, on one plane, and who sells
 * through it. Owned by a developer account and usable by several of its apps,
 * each linked through `app_stripe_connect_accounts`.
 *
 * Written only by `src/lib/merchant-profiles/`, which copies each change to the
 * older columns on `app_billing_config` and `app_stripe_connect_accounts` that
 * readers still use for one release.
 */
export const merchantProfiles = pgTable(
  "merchant_profiles",
  {
    id: text("id").primaryKey(),
    /** Null means platform-owned. */
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    /** true = live Stripe platform, false = sandbox. */
    livemode: boolean("livemode").notNull(),
    label: text("label").notNull(),
    stripeConnectedAccountId: text("stripe_connected_account_id").notNull(),
    /** How the merchant linked: account_link | oauth */
    stripeOnboardingMethod: text("stripe_onboarding_method"),
    stripeChargesEnabled: boolean("stripe_charges_enabled")
      .notNull()
      .default(false),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled")
      .notNull()
      .default(false),
    stripeDetailsSubmitted: boolean("stripe_details_submitted")
      .notNull()
      .default(false),
    /** Stripe's `crypto_payments` capability. Null until something reads it. */
    stripeCryptoPaymentsStatus: text("stripe_crypto_payments_status"),
    /** When the account could first take payments. */
    connectedAt: text("connected_at"),
    /** Invoice supplier. See the same columns on `app_billing_config`. */
    supplierCountry: text("supplier_country"),
    supplierName: text("supplier_name"),
    supplierBusinessType: text("supplier_business_type"),
    supplierAddressLine1: text("supplier_address_line1"),
    supplierAddressLine2: text("supplier_address_line2"),
    supplierAddressCity: text("supplier_address_city"),
    supplierAddressState: text("supplier_address_state"),
    supplierAddressPostalCode: text("supplier_address_postal_code"),
    supplierTaxId: text("supplier_tax_id"),
    supplierTaxIdOnFileAtStripe: boolean("supplier_tax_id_on_file_at_stripe")
      .notNull()
      .default(false),
    supplierSyncedAt: text("supplier_synced_at"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_merchant_profiles_account").on(t.stripeConnectedAccountId),
    index("idx_merchant_profiles_owner").on(t.ownerUserId),
  ],
);

/**
 * Which merchant profile an app uses on each Stripe plane. Both links are kept,
 * so an app can move between sandbox and live (`app_billing_config.stripe_livemode`
 * picks the active one) without onboarding again.
 *
 * The account id and flags here, and on `app_billing_config` for the active
 * plane, are copies of the profile, kept for one release so older code still
 * works on this database.
 */
export const appStripeConnectAccounts = pgTable(
  "app_stripe_connect_accounts",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    /** true = live Stripe platform, false = sandbox. */
    livemode: boolean("livemode").notNull(),
    /** Null only on a row written by code older than merchant profiles. */
    merchantProfileId: text("merchant_profile_id").references(
      () => merchantProfiles.id,
      { onDelete: "restrict" },
    ),
    stripeConnectedAccountId: text("stripe_connected_account_id").notNull(),
    /** How the merchant linked: account_link | oauth */
    stripeOnboardingMethod: text("stripe_onboarding_method"),
    stripeChargesEnabled: boolean("stripe_charges_enabled")
      .notNull()
      .default(false),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled")
      .notNull()
      .default(false),
    stripeDetailsSubmitted: boolean("stripe_details_submitted")
      .notNull()
      .default(false),
    connectedAt: text("connected_at"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_app_stripe_connect_accounts_plane").on(
      t.clientId,
      t.livemode,
    ),
    index("idx_app_stripe_connect_accounts_profile").on(t.merchantProfileId),
    index("idx_app_stripe_connect_accounts_account").on(
      t.stripeConnectedAccountId,
    ),
  ],
);

/**
 * The connected account and Stripe mode each Connect payment was created on,
 * keyed by the id Stripe gave it (`cs_…` Checkout session or `pi_…`
 * PaymentIntent). Written once, when the payment is created. Only settlement
 * reads it, so a late payment settles after its app was relinked; see
 * `src/lib/merchant-profiles/connect-payments.ts`.
 */
export const stripeConnectPayments = pgTable(
  "stripe_connect_payments",
  {
    stripePaymentId: text("stripe_payment_id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => developerApps.id, { onDelete: "cascade" }),
    stripeConnectedAccountId: text("stripe_connected_account_id").notNull(),
    livemode: boolean("livemode").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("idx_stripe_connect_payments_app").on(t.appId)],
);

/**
 * Per-owner cost-rail overrides, set by PymtHouse admins.
 *
 * The cost rail is account-level: a developer subscribes to PymtHouse once and
 * every app they own bills against it. These values constrain the owner, so
 * they are admin-set, never Builder-editable. A missing row means the owner is
 * on platform defaults (see lib/billing/platform-billing-defaults).
 *
 * See docs/adr-owner-vs-app-billing.md.
 */
export const ownerBillingConfig = pgTable(
  "owner_billing_config",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id),
    /**
     * Included usage granted per cycle on the Owner Starter plan (USD micros).
     * NULL = platform default. Changing this requires re-syncing the owner's
     * OpenMeter plan version, so it is applied deliberately, not on read.
     */
    starterIncludedUsdMicros: text("starter_included_usd_micros"),
    /** NULL = platform default. */
    endUserCap: integer("end_user_cap"),
    /**
     * Legacy unused column. Connect application fees live on app_billing_config;
     * owner admin APIs reject writes to this field.
     */
    applicationFeeBps: integer("application_fee_bps"),
    /** Free-text note for why this owner was moved off the defaults. */
    note: text("note"),
    /** users.id of the admin who last changed it, for attribution. */
    updatedBy: text("updated_by").references(() => users.id),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex("idx_owner_billing_config_owner").on(t.ownerUserId)],
);

/**
 * Singleton platform cost-rail defaults (id = "default").
 *
 * Owner Starter included allowance is admin-editable here so changing the
 * default for new developers (and base-key re-sync) does not require a
 * redeploy. When this row is absent the allowance is `"0"`. App / M2M Starter
 * seeding uses `OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS` separately.
 */
export const platformBillingSettings = pgTable("platform_billing_settings", {
  id: text("id").primaryKey(),
  ownerStarterIncludedUsdMicros: text("owner_starter_included_usd_micros").notNull(),
  /** OpenMeter + UI display name; NULL → OWNER_STARTER_PLAN_NAME fallback. */
  ownerStarterPlanName: text("owner_starter_plan_name"),
  /** One-time starter credit for each builder's M4 account; NULL → the built-in default. */
  builderStarterCreditUsdMicros: text("builder_starter_credit_usd_micros"),
  updatedBy: text("updated_by").references(() => users.id),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/**
 * Promotional credit from the platform default app's grant (migration 0059): the admin's funding of it,
 * and the starter and customer-service credits drawn from it into builders' allocations.
 */
export const platformPromoLedger = pgTable(
  "platform_promo_ledger",
  {
    id: text("id").primaryKey(),
    livemode: boolean("livemode").notNull(),
    kind: text("kind").$type<"fund" | "starter" | "credit" | "migration">().notNull(),
    payerId: text("payer_id"),
    amountUsdMicros: bigint("amount_usd_micros", { mode: "bigint" }).notNull(),
    operationRef: text("operation_ref").notNull().unique(),
    status: text("status").$type<"pending" | "applied" | "failed">().notNull(),
    note: text("note"),
    createdBy: text("created_by").references(() => users.id),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("platform_promo_starter_once").on(t.payerId, t.livemode).where(sql`${t.kind} = 'starter'`),
    index("platform_promo_ledger_pending").on(t.createdAt).where(sql`${t.status} = 'pending'`),
  ],
);

/**
 * Platform Owner Paid subscription tiers (flat monthly fee + included usage).
 * Sandbox Starter remains separate; these are Upgrade targets only.
 */
/** A payer's OpenMeter owner wallet moving into their builder account (drizzle/0061). */
export const ownerWalletMigrations = pgTable(
  "owner_wallet_migrations",
  {
    id: text("id").primaryKey(),
    payerId: text("payer_id").notNull(),
    livemode: boolean("livemode").notNull(),
    status: text("status").$type<"enrolled" | "snapshotted" | "completed" | "needs_operator">().notNull(),
    quiescedAt: timestamp("quiesced_at", { withTimezone: true }),
    paidUsdMicros: bigint("paid_usd_micros", { mode: "bigint" }),
    freeUsdMicros: bigint("free_usd_micros", { mode: "bigint" }),
    trialUsdMicros: bigint("trial_usd_micros", { mode: "bigint" }),
    starterUsdMicros: bigint("starter_usd_micros", { mode: "bigint" }),
    snapshottedAt: timestamp("snapshotted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: text("created_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("owner_wallet_migrations_payer").on(t.payerId, t.livemode),
    index("owner_wallet_migrations_open").on(t.livemode, t.payerId).where(sql`${t.status} in ('enrolled', 'snapshotted')`),
  ],
);

/** An app's move from OpenMeter to the clearinghouse (0064): made when its authority flips to m4. */
export const appMigrations = pgTable(
  "app_migrations",
  {
    appId: text("app_id")
      .primaryKey()
      .references(() => developerApps.id, { onDelete: "cascade" }),
    status: text("status").$type<"flipped" | "completed">().notNull(),
    flippedAt: timestamp("flipped_at", { withTimezone: true }).notNull(),
    livemode: boolean("livemode"),
    subscriptionsCancelledAt: timestamp("subscriptions_cancelled_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: text("created_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("app_migrations_open").on(t.appId).where(sql`${t.status} = 'flipped'`)],
);

/** An app user's OpenMeter balance moving into their allocation after their app moved (0065). */
export const appUserBalanceMigrations = pgTable(
  "app_user_balance_migrations",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => appMigrations.appId, { onDelete: "cascade" }),
    externalUserId: text("external_user_id").notNull(),
    status: text("status").$type<"enrolled" | "snapshotted" | "completed" | "needs_operator">().notNull(),
    paidUsdMicros: bigint("paid_usd_micros", { mode: "bigint" }),
    freeUsdMicros: bigint("free_usd_micros", { mode: "bigint" }),
    snapshottedAt: timestamp("snapshotted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_user_balance_migrations_user").on(t.appId, t.externalUserId),
    index("app_user_balance_migrations_open")
      .on(t.id)
      .where(sql`${t.status} in ('enrolled', 'snapshotted')`),
  ],
);

export const ownerSubscriptionTiers = pgTable(
  "owner_subscription_tiers",
  {
    id: text("id").primaryKey(),
    /** OpenMeter plan key, e.g. pymthouse_owner_paid or pymthouse_owner_paid_growth. */
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    /** Flat monthly fee as a decimal USD string, e.g. "20.00". */
    monthlyFeeUsd: text("monthly_fee_usd").notNull(),
    includedUsdMicros: text("included_usd_micros").notNull(),
    /** NULL = platform default retail rate. */
    overageRateUsd: text("overage_rate_usd"),
    sortOrder: integer("sort_order").notNull().default(0),
    active: integer("active").notNull().default(1),
    openmeterPlanId: text("openmeter_plan_id"),
    openmeterPlanVersion: integer("openmeter_plan_version"),
    lastSyncedAt: text("last_synced_at"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_owner_subscription_tiers_key").on(t.key),
    index("idx_owner_subscription_tiers_active_sort").on(t.active, t.sortOrder),
  ],
);

/**
 * Durable Owner Paid Upgrade operations.
 * Unique per (owner, plan_key). Completed claims may be reclaimed when the
 * owner's active OpenMeter subscription is on a different plan (A→B→A), so
 * re-selecting a prior tier is not blocked after moving away from it.
 */
export const ownerPaidUpgradeOperations = pgTable(
  "owner_paid_upgrade_operations",
  {
    id: text("id").primaryKey(),
    /** Stable key: `owner_paid_upgrade:{ownerUserId}:{planKey}`. */
    idempotencyKey: text("idempotency_key").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    planKey: text("plan_key").notNull(),
    /** pending | completed | failed */
    status: text("status").notNull().default("pending"),
    openmeterSubscriptionId: text("openmeter_subscription_id"),
    openmeterPlanId: text("openmeter_plan_id"),
    monthlyFeeUsd: text("monthly_fee_usd"),
    alreadyPaid: integer("already_paid").notNull().default(0),
    error: text("error"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_owner_paid_upgrade_operations_idempotency_key").on(
      t.idempotencyKey,
    ),
    uniqueIndex("idx_owner_paid_upgrade_operations_owner_plan").on(
      t.ownerUserId,
      t.planKey,
    ),
    index("idx_owner_paid_upgrade_operations_owner_status").on(
      t.ownerUserId,
      t.status,
    ),
  ],
);

export const appBillingOauthStates = pgTable(
  "app_billing_oauth_states",
  {
    id: text("id").primaryKey(),
    state: text("state").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_app_billing_oauth_states_expires").on(t.expiresAt)],
);

/** Maps end-users to merchant-owned Stripe customers on Connected Accounts. */
/**
 * Local registry of OpenMeter customers. Required once end-user keys drop the
 * `app_…:` prefix — OpenMeter can no longer be enumerated by clientId key prefix.
 */
export const billingCustomers = pgTable(
  "billing_customers",
  {
    id: text("id").primaryKey(),
    /** Canonical OpenMeter customer key (`{users.id}` or `eu_{end_users.id}`). */
    customerKey: text("customer_key").notNull(),
    /** `platform_user` | `end_user` */
    kind: text("kind").notNull(),
    platformUserId: text("platform_user_id"),
    endUserId: text("end_user_id").references(() => endUsers.id),
    /** developer_apps.id — attribution only; not part of the customer key. */
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    openmeterCustomerId: text("openmeter_customer_id").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_billing_customers_customer_key_client").on(
      t.customerKey,
      t.clientId,
    ),
    index("idx_billing_customers_client_id").on(t.clientId),
    index("idx_billing_customers_openmeter_id").on(t.openmeterCustomerId),
  ],
);

export const appUserStripeCustomers = pgTable(
  "app_user_stripe_customers",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    externalUserId: text("external_user_id").notNull(),
    stripeConnectedAccountId: text("stripe_connected_account_id").notNull(),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    openmeterCustomerId: text("openmeter_customer_id"),
    openmeterCustomerKey: text("openmeter_customer_key"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    /**
     * Scoped by connected account so an app user keeps a distinct `cus_` per
     * Stripe plane. Reads must filter on the account too — a bare
     * (clientId, externalUserId) lookup can match the other plane's customer.
     */
    uniqueIndex("idx_app_user_stripe_customers_unique").on(
      t.clientId,
      t.externalUserId,
      t.stripeConnectedAccountId,
    ),
    index("idx_app_user_stripe_customers_client_user").on(
      t.clientId,
      t.externalUserId,
    ),
  ],
);

/**
 * Durable lookup for a setup-mode Checkout session. Stripe completion webhooks
 * use it to resolve the app user without trusting a browser return URL.
 */
export const appUserPaymentMethodCheckouts = pgTable(
  "app_user_payment_method_checkouts",
  {
    stripeCheckoutSessionId: text("stripe_checkout_session_id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    externalUserId: text("external_user_id").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_app_user_payment_method_checkouts_client_user").on(
      t.clientId,
      t.externalUserId,
    ),
  ],
);

/** Idempotency audit for OpenMeter signed-ticket ingest (not balance source). */
export const usageIngestReceipts = pgTable(
  "usage_ingest_receipts",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => developerApps.id),
    requestId: text("request_id").notNull(),
    openmeterEventId: text("openmeter_event_id").notNull(),
    externalUserId: text("external_user_id"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_usage_ingest_receipts_client_request").on(
      t.clientId,
      t.requestId,
    ),
  ],
);

export const authAuditLog = pgTable("auth_audit_log", {
  id: text("id").primaryKey(),
  clientId: text("client_id").references(() => developerApps.id),
  actorUserId: text("actor_user_id"),
  action: text("action").notNull(),
  status: text("status").notNull(),
  correlationId: text("correlation_id").notNull(),
  metadata: text("metadata"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/** Idempotency audit for Turnkey balance → TicketBroker auto-funding. */
export const turnkeyFundingEvents = pgTable(
  "turnkey_funding_events",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    txHash: text("tx_hash"),
    address: text("address").notNull(),
    amountWei: text("amount_wei").notNull(),
    fundedWei: text("funded_wei"),
    status: text("status").notNull().default("pending"),
    error: text("error"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex("idx_turnkey_funding_events_idempotency_key").on(t.idempotencyKey),
  ],
);

/** Fiat on-ramp session ledger for MoonPay / Turnkey attribution and settlement. */
export const onrampSessions = pgTable(
  "onramp_sessions",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    externalUserId: text("external_user_id").notNull(),
    depositWalletAddress: text("deposit_wallet_address").notNull(),
    onrampTransactionId: text("onramp_transaction_id").notNull(),
    onrampProvider: text("onramp_provider").notNull().default("moonpay"),
    /** Turnkey sub-org that owns the on-ramp transaction (Wallet Kit session org). */
    turnkeyOrganizationId: text("turnkey_organization_id"),
    fiatCurrencyCode: text("fiat_currency_code"),
    fiatAmount: text("fiat_amount"),
    status: text("status").notNull().default("pending"),
    grantedUsdMicros: text("granted_usd_micros"),
    openmeterGrantId: text("openmeter_grant_id"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    settledAt: text("settled_at"),
  },
  (t) => [
    uniqueIndex("idx_onramp_sessions_transaction_id").on(t.onrampTransactionId),
    index("idx_onramp_sessions_client_user").on(t.clientId, t.externalUserId),
  ],
);

export const adminInvites = pgTable("admin_invites", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  usedBy: text("used_by").references(() => users.id),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const appAllowedDomains = pgTable("app_allowed_domains", {
  id: text("id").primaryKey(),
  appId: text("app_id")
    .notNull()
    .references(() => developerApps.id),
  domain: text("domain").notNull(),
  verified: integer("verified").notNull().default(0),
  purpose: text("purpose").notNull().default("cors"), // cors | customLogin
  verificationToken: text("verification_token"), // DNS TXT record value for verification
  verifiedAt: text("verified_at"), // ISO timestamp when domain was verified
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex("app_allowed_domains_app_id_domain_unique").on(table.appId, table.domain),
]);

/** Short-lived Ed25519 registration challenges (shared across app instances). */
export const networkAgentChallenges = pgTable(
  "network_agent_challenges",
  {
    challengeId: text("challenge_id").primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    nonce: text("nonce").notNull(),
    expiresAtMs: bigint("expires_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [
    index("network_agent_challenges_fingerprint_idx").on(table.fingerprint),
    index("network_agent_challenges_expires_idx").on(table.expiresAtMs),
  ],
);

/** Sliding-window rate buckets for agent challenge/register (shared across instances). */
export const networkAgentRateBuckets = pgTable(
  "network_agent_rate_buckets",
  {
    bucketKey: text("bucket_key").primaryKey(),
    count: integer("count").notNull(),
    resetAtMs: bigint("reset_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [index("network_agent_rate_buckets_reset_idx").on(table.resetAtMs)],
);

/** Per-app billing display currency and fiat->ETH oracle provider selection. */
export const appBillingOracleConfig = pgTable("app_billing_oracle_config", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => developerApps.id),
  billingDisplayCurrency: text("billing_display_currency").notNull().default("USD"),
  billingOracleProviderKey: text("billing_oracle_provider_key")
    .notNull()
    .default("global_eth_usd"),
  billingOracleProviderConfig: jsonb("billing_oracle_provider_config").$type<
    Record<string, unknown> | null
  >(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex("idx_app_billing_oracle_config_client_id").on(table.clientId),
]);

// ============================================
// Billing Oracle Tables
// ============================================

/** ETH/USD spot price snapshots from public exchanges. */
export const priceOracleSnapshots = pgTable(
  "price_oracle_snapshots",
  {
    id: text("id").primaryKey(),
    /** Asset symbol, e.g. "ETH". */
    symbol: text("symbol").notNull(),
    /** Decimal USD price as a string to avoid float imprecision. */
    priceUsd: text("price_usd").notNull(),
    /** binance | kraken | public_exchange | env | default */
    source: text("source").notNull(),
    /** ISO timestamp of the exchange observation. */
    fetchedAt: text("fetched_at").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_price_oracle_snapshots_symbol_fetched_at").on(t.symbol, t.fetchedAt),
  ],
);

/** node-oidc-provider adapter storage (JSON payloads). */
export const oidcPayloads = pgTable(
  "oidc_payloads",
  {
    id: text("id").notNull(),
    model: text("model").notNull(),
    payload: text("payload").notNull(),
    expiresAt: integer("expires_at"),
    consumedAt: integer("consumed_at"),
    uid: text("uid"),
    userCode: text("user_code"),
    grantId: text("grant_id"),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.model] }),
    index("idx_oidc_payloads_uid").on(t.uid),
    index("idx_oidc_payloads_uid_model").on(t.uid, t.model),
    index("idx_oidc_payloads_user_code").on(t.userCode),
    index("idx_oidc_payloads_grant_id").on(t.grantId),
    index("idx_oidc_payloads_expires").on(t.expiresAt),
  ],
);

// Type exports
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type SignerConfig = typeof signerConfig.$inferSelect;
export type EndUser = typeof endUsers.$inferSelect;
export type NewEndUser = typeof endUsers.$inferInsert;
export type AppUser = typeof appUsers.$inferSelect;
export type NewAppUser = typeof appUsers.$inferInsert;
export type BillingCustomer = typeof billingCustomers.$inferSelect;
export type NewBillingCustomer = typeof billingCustomers.$inferInsert;
export type StreamSession = typeof streamSessions.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type OidcSigningKey = typeof oidcSigningKeys.$inferSelect;
export type OidcClient = typeof oidcClients.$inferSelect;
export type DeveloperApp = typeof developerApps.$inferSelect;
export type NewDeveloperApp = typeof developerApps.$inferInsert;
export type AdminInvite = typeof adminInvites.$inferSelect;
export type AppAllowedDomain = typeof appAllowedDomains.$inferSelect;
export type AppBillingOracleConfig = typeof appBillingOracleConfig.$inferSelect;
export type ProviderAdmin = typeof providerAdmins.$inferSelect;
export type Plan = typeof plans.$inferSelect;
export type NewPlan = typeof plans.$inferInsert;
export type PlanCapabilityBundle = typeof planCapabilityBundles.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type AuthAuditLog = typeof authAuditLog.$inferSelect;
export type TurnkeyFundingEvent = typeof turnkeyFundingEvents.$inferSelect;
export type NewTurnkeyFundingEvent = typeof turnkeyFundingEvents.$inferInsert;
export type OnrampSession = typeof onrampSessions.$inferSelect;
export type NewOnrampSession = typeof onrampSessions.$inferInsert;
export type PriceOracleSnapshot = typeof priceOracleSnapshots.$inferSelect;
export type NewPriceOracleSnapshot = typeof priceOracleSnapshots.$inferInsert;
export type AppOpenMeterConfig = typeof appOpenMeterConfig.$inferSelect;
export type UsageIngestReceipt = typeof usageIngestReceipts.$inferSelect;
