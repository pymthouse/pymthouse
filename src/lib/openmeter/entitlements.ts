import type { OpenMeter } from "@openmeter/sdk";
import type { ResolvedBillingIdentity } from "@/lib/openmeter/billing-identity";
import {
  BILLABLE_SECS_METER,
  CREATE_SIGNED_TICKET_EVENT_TYPE,
  FEE_WEI_METER,
  getHostedOpenMeterUrl,
  NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
  NETWORK_FEE_USD_MICROS_METER,
  SIGNED_TICKET_COUNT_METER,
  SIGNED_TICKET_EVENT_SOURCE,
} from "./constants";
import { ensureOpenMeterCustomer } from "./customers";
import {
  getHostedTrialOpenMeterClient,
  getTrialFeatureKeyForApp,
} from "./client-factory";
import {
  getKonnectCreditBalance,
  readKonnectUsdCreditBalance,
  usdMicrosToDecimalDollars,
} from "./konnect-credits";
import { resolveSignedTicketAppAttribution } from "./signed-ticket-attribution";
import { shouldUseKonnectRoutes } from "./route-mode";
import { JOB_EVENT_METERS, toSelfHostedMeter } from "./job-event-meters";

export type { OpenMeterCustomerIdentity } from "./customers";
export { ensureOpenMeterCustomer } from "./customers";

export type TrialCreditBalance = {
  hasAccess: boolean;
  balanceUsdMicros: string;
  consumedUsdMicros: string;
  lifetimeGrantedUsdMicros: string;
};

/** End-user credit balance: Konnect GET /credits/balance, no reconstructed totals. */
export type AppUserCreditBalance = {
  externalUserId: string;
  customerId: string;
  currency: string;
  live: string;
  pending: string;
  settled: string;
  retrievedAt: string | null;
};

export async function grantTrialCredits(input: {
  client: OpenMeter;
  customerKey: string;
  featureKey: string;
  amountUsdMicros: bigint;
}): Promise<void> {
  await input.client.customers.entitlements.createGrant(
    input.customerKey,
    input.featureKey,
    {
      amount: Number(input.amountUsdMicros),
      priority: 1,
      effectiveAt: new Date(),
      expiration: { duration: "YEAR", count: 1 },
    },
  );
}

/** Konnect prepaid credits ledger (GET /credits/balance + grants list). */
async function getKonnectTrialCreditBalance(input: {
  customerId: string;
  apiKey?: string;
}): Promise<TrialCreditBalance | null> {
  const credits = await getKonnectCreditBalance({
    customerId: input.customerId,
    apiKey: input.apiKey,
  });
  if (!credits) {
    return null;
  }

  return {
    hasAccess: credits.balanceUsdMicros > 0n,
    balanceUsdMicros: credits.balanceUsdMicros.toString(),
    consumedUsdMicros: credits.consumedUsdMicros.toString(),
    lifetimeGrantedUsdMicros: credits.lifetimeGrantedUsdMicros.toString(),
  };
}

export async function getTrialCreditBalance(input: {
  clientId: string;
  externalUserId: string;
  featureKey?: string;
  /** Pre-resolved billing identity — avoids a duplicate DB lookup when the caller already has it. */
  identity?: ResolvedBillingIdentity;
}): Promise<TrialCreditBalance | null> {
  const client = getHostedTrialOpenMeterClient();
  if (!client) {
    return null;
  }

  const { resolveOpenMeterBillingIdentity } = await import(
    "@/lib/openmeter/billing-identity"
  );
  const identity =
    input.identity ??
    (await resolveOpenMeterBillingIdentity({
      clientId: input.clientId,
      externalUserId: input.externalUserId,
    }));
  const customerKey = identity.customerKey;
  const featureKey =
    input.featureKey || (await getTrialFeatureKeyForApp(identity.developerAppId));

  const customer = await ensureOpenMeterCustomer(client, customerKey);
  const apiKey = process.env.OPENMETER_API_KEY?.trim();

  if (shouldUseKonnectRoutes(getHostedOpenMeterUrl(), apiKey)) {
    return getKonnectTrialCreditBalance({
      customerId: customer.id,
      apiKey,
    });
  }

  const value = await client.customers.entitlements.value(customerKey, featureKey);
  if (!value) {
    return {
      hasAccess: false,
      balanceUsdMicros: "0",
      consumedUsdMicros: "0",
      lifetimeGrantedUsdMicros: "0",
    };
  }

  // Keep integer micros (including 1–99) so the mint gate matches Konnect/collector.
  const balance = entitlementAmountToMicros(value.balance);
  const usage = entitlementAmountToMicros(value.usage);
  const grantedRaw = value.totalAvailableGrantAmount;
  const granted =
    grantedRaw == null ? balance + usage : entitlementAmountToMicros(grantedRaw);

  return {
    hasAccess: balance > 0n,
    balanceUsdMicros: balance.toString(),
    consumedUsdMicros: usage.toString(),
    lifetimeGrantedUsdMicros: granted.toString(),
  };
}

/**
 * Resolve the OpenMeter customer, then return Konnect credits/balance
 * (`live` / `pending` / `settled`) for one currency. Does not list grants.
 */
export async function readAppUserCreditBalance(input: {
  clientId: string;
  externalUserId: string;
  currency?: string;
  featureKey?: string;
}): Promise<AppUserCreditBalance | null> {
  const client = getHostedTrialOpenMeterClient();
  if (!client) {
    return null;
  }

  const { resolveOpenMeterBillingIdentity } = await import(
    "@/lib/openmeter/billing-identity"
  );
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
  });
  const customer = await ensureOpenMeterCustomer(client, identity.customerKey);
  const apiKey = process.env.OPENMETER_API_KEY?.trim();
  const currency = (input.currency ?? "USD").trim().toUpperCase() || "USD";

  if (shouldUseKonnectRoutes(getHostedOpenMeterUrl(), apiKey)) {
    const snapshot = await readKonnectUsdCreditBalance({
      customerId: customer.id,
      currency,
      featureKey: input.featureKey,
      apiKey,
    });
    if (!snapshot) {
      return null;
    }
    return {
      externalUserId: input.externalUserId,
      customerId: customer.id,
      currency: snapshot.currency,
      live: snapshot.live,
      pending: snapshot.pending,
      settled: snapshot.settled,
      retrievedAt: snapshot.retrievedAt,
    };
  }

  const featureKey =
    input.featureKey?.trim() ||
    (await getTrialFeatureKeyForApp(identity.developerAppId));
  const value = await client.customers.entitlements.value(
    identity.customerKey,
    featureKey,
  );
  const remaining = value ? entitlementAmountToMicros(value.balance) : 0n;
  const dollars = usdMicrosToDecimalDollars(remaining > 0n ? remaining : 0n);
  return {
    externalUserId: input.externalUserId,
    customerId: customer.id,
    currency,
    live: dollars,
    pending: dollars,
    settled: dollars,
    retrievedAt: null,
  };
}

/** Parse self-hosted OpenMeter entitlement amounts into non-negative USD micros. */
function entitlementAmountToMicros(value: unknown): bigint {
  if (value == null) return 0n;
  if (typeof value === "bigint") return value > 0n ? value : 0n;
  if (typeof value === "number") return numberToMicros(value);
  if (typeof value === "string") return parseStringMicros(value);
  return 0n;
}

function numberToMicros(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

function parseStringMicros(value: string): bigint {
  const trimmed = value.trim();
  if (!trimmed) return 0n;
  if (/^\d+$/.test(trimmed)) {
    try {
      return BigInt(trimmed);
    } catch {
      return 0n;
    }
  }
  return numberToMicros(Number(trimmed));
}

export type SignedTicketOpenMeterEvent = {
  requestId: string;
  clientId: string;
  externalUserId: string;
  networkFeeUsdMicros: string;
  feeWei?: string;
  pixels?: string;
  pipeline?: string;
  /** Signer model attribution (`data.app`). Preferred over `modelId`. */
  app?: string;
  /** Historical ingest field; mapped onto `app` when `app` is empty. */
  modelId?: string;
  manifestId?: string;
  billableSecs?: number;
  gatewayRequestId?: string;
  ethUsdPrice?: string;
  ethUsdRoundId?: string;
  ethUsdObservedAt?: string;
};

export async function ingestSignedTicketEvent(input: {
  client: OpenMeter;
  event: SignedTicketOpenMeterEvent;
}): Promise<void> {
  const usageSubject = input.event.externalUserId.trim();
  const { buildPayerActorWireSubject, resolveOpenMeterBillingIdentity } =
    await import("@/lib/openmeter/billing-identity");
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: input.event.clientId,
    externalUserId: usageSubject,
  });
  // CloudEvent subject = payer (Konnect customer key).
  // data.external_user_id = actor (integrator external id) for meter groupBy.
  // Wire auth_id embeds payer#actor so the Kafka collector can split them.
  const meterSubject = identity.payerCustomerKey;
  const wireUsageSubject = buildPayerActorWireSubject({
    payerCustomerKey: identity.payerCustomerKey,
    payerKind: identity.payerKind,
    actorExternalUserId: identity.actorExternalUserId,
  });
  const wireAuthId = `${identity.publicClientId}:${wireUsageSubject}`;
  const billingSubjectKind =
    identity.payerKind === "platform_user"
      ? "owner_wallet"
      : "app_user_wallet";

  // Numbers (not strings) so OpenMeter SUM $.fee_wei / $.billable_secs accumulate.
  // Wei must be a non-negative integer within Number.MAX_SAFE_INTEGER (Konnect SUM).
  const feeWei =
    input.event.feeWei != null ? parseSafeWeiNumber(input.event.feeWei) : undefined;
  const billableSecs =
    input.event.billableSecs != null && Number.isFinite(input.event.billableSecs)
      ? input.event.billableSecs
      : 0;
  const pipeline = input.event.pipeline || "unknown";
  const app = resolveSignedTicketAppAttribution({
    app: input.event.app,
    pipeline,
    modelId: input.event.modelId,
  });

  await input.client.events.ingest({
    specversion: "1.0",
    type: CREATE_SIGNED_TICKET_EVENT_TYPE,
    id: input.event.requestId,
    source: SIGNED_TICKET_EVENT_SOURCE,
    subject: meterSubject,
    data: {
      schema_version: "2",
      client_id: identity.publicClientId,
      usage_subject: meterSubject,
      usage_subject_type:
        identity.payerKind === "platform_user"
          ? "app_owner"
          : "external_user_id",
      external_user_id: identity.actorExternalUserId,
      billing_subject_key: identity.payerCustomerKey,
      billing_subject_kind: billingSubjectKind,
      // Collector schema v2 only sets actor_end_user_id for stable eu_… keys.
      actor_end_user_id: identity.actorEndUserId.startsWith("eu_")
        ? identity.actorEndUserId
        : "",
      network_fee_usd_micros: Number(input.event.networkFeeUsdMicros),
      fee_wei: feeWei,
      pixels: input.event.pixels,
      pipeline,
      app,
      // Dual-write for tenants whose meters still groupBy model_id (#501).
      model_id: app,
      manifest_id: input.event.manifestId?.trim() || "unknown",
      billable_secs: billableSecs,
      gateway_request_id: input.event.gatewayRequestId,
      eth_usd_price: input.event.ethUsdPrice,
      eth_usd_round_id: input.event.ethUsdRoundId,
      eth_usd_observed_at: input.event.ethUsdObservedAt,
      auth_id: wireAuthId,
      openmeter_customer_key: identity.payerCustomerKey,
    },
  });
}

/**
 * Parse Wei for OpenMeter SUM valueProperty: non-negative integer only,
 * within Number.MAX_SAFE_INTEGER (reject decimals/exponents/oversized values).
 */
export function parseSafeWeiNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  try {
    const wei = BigInt(trimmed);
    if (wei > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(wei);
  } catch {
    return undefined;
  }
}

const ANALYTICS_METER_GROUP_BY = {
  client_id: "$.client_id",
  external_user_id: "$.external_user_id",
  pipeline: "$.pipeline",
  app: "$.app",
  manifest_id: "$.manifest_id",
} as const;

export const OPENMETER_METER_DEFINITIONS = [
  {
    slug: NETWORK_FEE_USD_MICROS_METER,
    description:
      "Livepeer signed-ticket network fee (USD micros) — SUM of signer computed_fee_usd_micros; grouped by client, user, pipeline, app",
    eventType: CREATE_SIGNED_TICKET_EVENT_TYPE,
    aggregation: "SUM" as const,
    valueProperty: "$.network_fee_usd_micros",
    groupBy: {
      client_id: "$.client_id",
      external_user_id: "$.external_user_id",
      pipeline: "$.pipeline",
      app: "$.app",
    },
  },
  {
    slug: SIGNED_TICKET_COUNT_METER,
    description: "Signed ticket count per user",
    eventType: CREATE_SIGNED_TICKET_EVENT_TYPE,
    aggregation: "COUNT" as const,
    groupBy: {
      client_id: "$.client_id",
      external_user_id: "$.external_user_id",
      pipeline: "$.pipeline",
      app: "$.app",
    },
  },
  {
    slug: FEE_WEI_METER,
    description:
      "Analytics: SUM of signed-ticket fee_wei (Wei); grouped by client, user, pipeline, app, manifest",
    eventType: CREATE_SIGNED_TICKET_EVENT_TYPE,
    aggregation: "SUM" as const,
    valueProperty: "$.fee_wei",
    groupBy: { ...ANALYTICS_METER_GROUP_BY },
  },
  {
    slug: NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
    description:
      "Analytics: SUM of network fee USD micros grouped by manifest_id (per-stream cost)",
    eventType: CREATE_SIGNED_TICKET_EVENT_TYPE,
    aggregation: "SUM" as const,
    valueProperty: "$.network_fee_usd_micros",
    groupBy: { ...ANALYTICS_METER_GROUP_BY },
  },
  {
    slug: BILLABLE_SECS_METER,
    description:
      "Analytics: SUM of billable_secs; grouped by client, user, pipeline, app, manifest",
    eventType: CREATE_SIGNED_TICKET_EVENT_TYPE,
    aggregation: "SUM" as const,
    valueProperty: "$.billable_secs",
    groupBy: { ...ANALYTICS_METER_GROUP_BY },
  },
  ...JOB_EVENT_METERS.map(toSelfHostedMeter),
];

export {
  BILLABLE_SECS_METER,
  DEFAULT_TRIAL_FEATURE_KEY,
  FEE_WEI_METER,
  NETWORK_FEE_USD_MICROS_BY_MANIFEST_METER,
  NETWORK_FEE_USD_MICROS_METER,
  SIGNED_TICKET_COUNT_METER,
} from "./constants";
