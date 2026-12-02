import { eq, inArray } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, developerApps, endUsers, oidcClients, users } from "@/db/schema";
import { createAsyncTtlCache, resolveCacheTtlSeconds } from "@/lib/async-ttl-cache";
import { findOrCreateAppEndUser } from "@/lib/billing";
import {
  buildEndUserCustomerKey,
  buildOpenMeterCustomerKey,
  buildOwnerCustomerKey,
  buildOwnerWireSubject,
  buildSandboxEndUserCustomerKey,
  isEndUserCustomerKey,
  isEndUserRowId,
  isOwnerWireSubject,
  normalizePlatformUserId,
  parseCustomerKey,
  parseEndUserCustomerKey,
  parseOwnerCustomerKey,
} from "@/lib/openmeter/customer-key";

/** JWT claim: owner_rollup end-user tokens name the app owner's wallet (legacy). */
export const COST_OWNER_USER_ID_CLAIM = "cost_owner_user_id";

/** JWT claim: OpenMeter payer customer key (owner bare id, `eu_…`, or `sbx_eu_…`). */
export const BILLING_SUBJECT_KEY_CLAIM = "billing_subject_key";

/** Separator between payer and actor in the wire `usage_subject`. */
export const PAYER_ACTOR_WIRE_SEPARATOR = "#";

export type BillingPayerKind = "platform_user" | "end_user";

export type ResolvedBillingIdentity = {
  /**
   * Konnect customer key for credits, Starter, and CloudEvent subject.
   * Alias of {@link payerCustomerKey} — kept for call-site churn.
   */
  customerKey: string;
  /** OpenMeter customer that is charged (payer). Never encodes an app id. */
  payerCustomerKey: string;
  payerKind: BillingPayerKind;
  /**
   * Platform users.id of the cost-rail wallet when the payer is a platform user.
   * Set for owners, Explorers, and owner_rollup end-users.
   */
  payerPlatformUserId?: string;
  isOwner: boolean;
  /**
   * True when network usage, spendable balance, and prepaid credits live on
   * the owner platform wallet — including owner_rollup end-users who are not
   * themselves the owner.
   */
  sharesOwnerCostRail: boolean;
  /**
   * Stable actor customer key (`eu_{end_users.id}`) when the actor is an
   * end-user; bare platform user id when the actor is the owner / Explorer.
   */
  actorEndUserId: string;
  /** App-scoped external user id used for meter groupBy / analytics. */
  actorExternalUserId: string;
  /** Public OIDC client_id (`app_…`) for event data and end-user keys. */
  publicClientId: string;
  /** developer_apps.id for plans / app_users rows. */
  developerAppId: string;
  /**
   * Legacy compound customer key `app_…:externalUserId` for dual-read during
   * the end-user customer migration. Absent for pure platform-user payers.
   */
  legacyCompoundCustomerKey?: string;
};

type AppIdentityRow = {
  developerAppId: string;
  publicClientId: string;
  ownerId: string;
  isPlatformDefault: boolean;
  billingMode: "owner_rollup" | "merchant";
  /** Merchant Connect Stripe plane. Missing config reads as live. */
  stripeLivemode: boolean;
};

function platformUserIdentity(input: {
  platformUserId: string;
  isOwner: boolean;
  publicClientId: string;
  developerAppId: string;
  actorExternalUserId: string;
}): ResolvedBillingIdentity {
  const payerCustomerKey = buildOwnerCustomerKey(input.platformUserId);
  return {
    customerKey: payerCustomerKey,
    payerCustomerKey,
    payerKind: "platform_user",
    payerPlatformUserId: input.platformUserId,
    isOwner: input.isOwner,
    sharesOwnerCostRail: true,
    actorEndUserId: input.platformUserId,
    actorExternalUserId: input.actorExternalUserId,
    publicClientId: input.publicClientId,
    developerAppId: input.developerAppId,
  };
}

function endUserIdentity(input: {
  payerCustomerKey: string;
  payerKind: BillingPayerKind;
  payerPlatformUserId?: string;
  sharesOwnerCostRail: boolean;
  actorEndUserId: string;
  actorExternalUserId: string;
  publicClientId: string;
  developerAppId: string;
  legacyCompoundCustomerKey: string;
}): ResolvedBillingIdentity {
  return {
    customerKey: input.payerCustomerKey,
    payerCustomerKey: input.payerCustomerKey,
    payerKind: input.payerKind,
    payerPlatformUserId: input.payerPlatformUserId,
    isOwner: false,
    sharesOwnerCostRail: input.sharesOwnerCostRail,
    actorEndUserId: input.actorEndUserId,
    actorExternalUserId: input.actorExternalUserId,
    publicClientId: input.publicClientId,
    developerAppId: input.developerAppId,
    legacyCompoundCustomerKey: input.legacyCompoundCustomerKey,
  };
}

async function resolveEndUserActorIds(input: {
  developerAppId: string;
  publicClientId: string;
  externalUserId: string;
}): Promise<{
  actorEndUserId: string;
  endUserCustomerKey: string;
  legacyCompoundCustomerKey: string;
}> {
  const { id: endUserRowId } = await findOrCreateAppEndUser(
    input.developerAppId,
    input.externalUserId,
  );
  const endUserCustomerKey = buildEndUserCustomerKey(endUserRowId);
  return {
    actorEndUserId: endUserCustomerKey,
    endUserCustomerKey,
    legacyCompoundCustomerKey: buildOpenMeterCustomerKey(
      input.publicClientId,
      input.externalUserId,
    ),
  };
}

/**
 * OpenMeter customer for app-user retail billing (payment methods, Checkout).
 * Owner-rollup end-users keep `eu_{end_users.id}` so cards never land on the
 * owner wallet. Merchant sandbox payers use `sbx_eu_{id}` (the identity
 * customer key). Owners and Explorers use the owner customer key.
 */
export function appUserRetailCustomerKey(
  identity: ResolvedBillingIdentity,
): string {
  if (
    identity.sharesOwnerCostRail &&
    isEndUserCustomerKey(identity.actorEndUserId)
  ) {
    return identity.actorEndUserId;
  }
  return identity.customerKey;
}

/**
 * OpenMeter keys to read for an app-user wallet (grants, usage, invoices).
 * Retail/payer first (`eu_…` live, `sbx_eu_…` sandbox); never the owner
 * wallet on owner_rollup. Legacy compound is dual-read only.
 */
export function appUserOpenMeterLookupKeys(
  identity: ResolvedBillingIdentity,
): string[] {
  const retail = appUserRetailCustomerKey(identity);
  const keys = [retail];
  if (
    identity.customerKey !== retail &&
    !identity.sharesOwnerCostRail
  ) {
    keys.push(identity.customerKey);
  }
  const legacy = identity.legacyCompoundCustomerKey?.trim();
  if (legacy && legacy !== retail) {
    keys.push(legacy);
  }
  return [...new Set(keys.filter((key) => key.trim()))];
}

/** Owner wallet id when this identity's cost rail is the shared owner customer. */
export function ownerCostRailUserId(
  identity: ResolvedBillingIdentity,
): string | undefined {
  if (!identity.sharesOwnerCostRail) {
    return undefined;
  }
  const ownerUserId = identity.payerPlatformUserId?.trim();
  return ownerUserId || undefined;
}

/**
 * Webhook / mint cache key for spendable checks: `owner:{id}` on the cost rail
 * so owner_rollup end-users share the owner's balance gate; otherwise the
 * payer customer key (or actor external id as a last resort).
 */
export function signerBalanceGateSubject(
  identity: ResolvedBillingIdentity,
  externalUserId: string,
): string {
  const ownerUserId = ownerCostRailUserId(identity);
  if (ownerUserId) {
    return buildOwnerWireSubject(ownerUserId);
  }
  if (identity.payerCustomerKey.trim()) {
    return identity.payerCustomerKey.trim();
  }
  return externalUserId.trim();
}

/**
 * @deprecated Prefer {@link billingSubjectClaim}. Kept so existing call sites
 * and JWTs minted before the cutover continue to work.
 */
export function costOwnerUserIdClaim(
  identity: ResolvedBillingIdentity,
): Record<string, string> {
  const ownerUserId = ownerCostRailUserId(identity);
  if (!ownerUserId || identity.isOwner) {
    return {};
  }
  return { [COST_OWNER_USER_ID_CLAIM]: ownerUserId };
}

/**
 * JWT claims that tell the webhook which OpenMeter customer to bill.
 * Emits `billing_subject_key` for every non-owner payer; also keeps
 * `cost_owner_user_id` for owner_rollup so pre-cutover collectors still work.
 */
export function billingSubjectClaim(
  identity: ResolvedBillingIdentity,
): Record<string, string> {
  if (identity.isOwner && identity.payerKind === "platform_user") {
    return {};
  }
  const claims: Record<string, string> = {
    [BILLING_SUBJECT_KEY_CLAIM]: identity.payerCustomerKey,
  };
  const ownerUserId = ownerCostRailUserId(identity);
  if (ownerUserId && !identity.isOwner) {
    claims[COST_OWNER_USER_ID_CLAIM] = ownerUserId;
  }
  return claims;
}

/**
 * Build the wire `usage_subject` that go-livepeer embeds in `auth_id`.
 * Format: `{payerWire}#{actorExternalUserId}` when the actor differs from the
 * payer wire form; bare payer wire otherwise (owner self-usage).
 */
export function buildPayerActorWireSubject(input: {
  payerCustomerKey: string;
  payerKind: BillingPayerKind;
  actorExternalUserId: string;
}): string {
  const actor = input.actorExternalUserId.trim();
  const payerWire =
    input.payerKind === "platform_user"
      ? buildOwnerWireSubject(input.payerCustomerKey)
      : input.payerCustomerKey.trim();
  if (!actor || actor === payerWire || actor === input.payerCustomerKey.trim()) {
    return payerWire;
  }
  return `${payerWire}${PAYER_ACTOR_WIRE_SEPARATOR}${actor}`;
}

export function parsePayerActorWireSubject(usageSubject: string): {
  payerWire: string;
  actorExternalUserId: string | null;
} {
  const trimmed = usageSubject.trim();
  const sep = trimmed.indexOf(PAYER_ACTOR_WIRE_SEPARATOR);
  if (sep <= 0 || sep >= trimmed.length - 1) {
    return { payerWire: trimmed, actorExternalUserId: null };
  }
  return {
    payerWire: trimmed.slice(0, sep),
    actorExternalUserId: trimmed.slice(sep + 1),
  };
}

/** Mint/webhook spendable cache key: payer side of `payer#actor`. */
export function signerSpendableCacheSubject(usageSubject: string): string {
  return parsePayerActorWireSubject(usageSubject).payerWire;
}

/**
 * Neon/OpenMeter lookup id from a webhook `usage_subject`.
 * Actor is the app external id mint used; fall back to the bare payer wire.
 */
export function signerSpendableLookupSubject(usageSubject: string): string {
  const parsed = parsePayerActorWireSubject(usageSubject);
  return parsed.actorExternalUserId ?? parsed.payerWire;
}

/**
 * Map JWT claims onto the webhook usage_subject the collector bills.
 * Prefer `billing_subject_key`; fall back to `cost_owner_user_id` so tokens
 * minted before the cutover still land on the owner wallet.
 */
export function wireUsageSubjectFromJwt(input: {
  userType: string;
  usageSubject: string;
  billingSubjectKey?: string | null;
  costOwnerUserId?: string | null;
  actorExternalUserId?: string | null;
}): {
  usageSubject: string;
  usageSubjectType: "app_owner" | "external_user_id";
} {
  const billingSubjectKey = input.billingSubjectKey?.trim() || "";
  const costOwnerUserId = input.costOwnerUserId?.trim() || "";
  const actor =
    input.actorExternalUserId?.trim() || input.usageSubject.trim() || "";

  if (billingSubjectKey) {
    const parsed = parseCustomerKey(billingSubjectKey);
    // Compound legacy keys must never take the owner: wire path — that would
    // meter to a non-existent owner wallet (attributed nowhere).
    if (parsed?.kind === "legacy_compound") {
      const wire = buildPayerActorWireSubject({
        payerCustomerKey: billingSubjectKey,
        payerKind: "end_user",
        actorExternalUserId: actor,
      });
      return { usageSubject: wire, usageSubjectType: "external_user_id" };
    }
    const payerKind: BillingPayerKind =
      parsed?.kind === "end_user" ? "end_user" : "platform_user";
    const wire = buildPayerActorWireSubject({
      payerCustomerKey: billingSubjectKey,
      payerKind,
      actorExternalUserId: actor,
    });
    return {
      usageSubject: wire,
      usageSubjectType:
        payerKind === "platform_user" ? "app_owner" : "external_user_id",
    };
  }

  if (costOwnerUserId) {
    return {
      usageSubject: buildPayerActorWireSubject({
        payerCustomerKey: costOwnerUserId,
        payerKind: "platform_user",
        actorExternalUserId: actor,
      }),
      usageSubjectType: "app_owner",
    };
  }

  if (input.userType.trim() !== "app_owner") {
    return {
      usageSubject: input.usageSubject,
      usageSubjectType: "external_user_id",
    };
  }
  const bareId = input.usageSubject.trim();
  if (!bareId || bareId.startsWith("owner:")) {
    return {
      usageSubject: bareId,
      usageSubjectType: "app_owner",
    };
  }
  return {
    usageSubject: buildOwnerWireSubject(bareId),
    usageSubjectType: "app_owner",
  };
}

function billingModeFromRow(
  billingMode: string | null | undefined,
): "owner_rollup" | "merchant" {
  return billingMode === "merchant" ? "merchant" : "owner_rollup";
}

async function loadAppIdentity(clientIdOrAppId: string): Promise<AppIdentityRow | null> {
  const id = clientIdOrAppId.trim();
  if (!id) {
    return null;
  }

  const appSelect = {
    developerAppId: developerApps.id,
    publicClientId: oidcClients.clientId,
    ownerId: developerApps.ownerId,
    isPlatformDefault: developerApps.isPlatformDefault,
    billingMode: appBillingConfig.billingMode,
    stripeLivemode: appBillingConfig.stripeLivemode,
  };

  const byPublic = await db
    .select(appSelect)
    .from(developerApps)
    .innerJoin(oidcClients, eq(developerApps.oidcClientId, oidcClients.id))
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .where(eq(oidcClients.clientId, id))
    .limit(1);

  if (byPublic[0]?.publicClientId) {
    return {
      developerAppId: byPublic[0].developerAppId,
      publicClientId: byPublic[0].publicClientId,
      ownerId: byPublic[0].ownerId,
      isPlatformDefault: byPublic[0].isPlatformDefault === 1,
      billingMode: billingModeFromRow(byPublic[0].billingMode),
      stripeLivemode: byPublic[0].stripeLivemode !== false,
    };
  }

  const byAppId = await db
    .select(appSelect)
    .from(developerApps)
    .leftJoin(oidcClients, eq(developerApps.oidcClientId, oidcClients.id))
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .where(eq(developerApps.id, id))
    .limit(1);

  const row = byAppId[0];
  if (!row?.developerAppId) {
    return null;
  }
  return {
    developerAppId: row.developerAppId,
    publicClientId: row.publicClientId?.trim() || row.developerAppId,
    ownerId: row.ownerId,
    isPlatformDefault: row.isPlatformDefault === 1,
    billingMode: billingModeFromRow(row.billingMode),
    stripeLivemode: row.stripeLivemode !== false,
  };
}

/**
 * App→client→owner mappings change only on rare admin operations, but the
 * remote-signer hot path resolves them many times per request across mint,
 * provisioning, and balance reads. Merchant payer keys also depend on
 * stripeLivemode (`eu_` vs `sbx_eu_`), so the app row is always re-read and
 * the identity cache is keyed by billing plane. findOrCreateAppEndUser still
 * runs at most once per (client, user, plane) within the TTL.
 */
let identityCache: ReturnType<
  typeof createAsyncTtlCache<ResolvedBillingIdentity>
> | null = null;

function getIdentityCache() {
  identityCache ??= createAsyncTtlCache<ResolvedBillingIdentity>({
    ttlSeconds: resolveCacheTtlSeconds("BILLING_IDENTITY_CACHE_TTL_SECONDS", 300),
  });
  return identityCache;
}

export function resetBillingIdentityCache(): void {
  identityCache = null;
}

function identityCacheKey(input: {
  clientId: string;
  externalUserId: string;
  app: AppIdentityRow | null;
}): string {
  const plane = input.app
    ? `${input.app.billingMode}\u0000${input.app.stripeLivemode ? "1" : "0"}`
    : "";
  return `${input.clientId}\u0000${input.externalUserId}\u0000${plane}`;
}

/**
 * Resolve the OpenMeter billing customer for an (app, external user) pair.
 * App owners and owner_rollup end-users share the owner's `{users.id}` wallet;
 * platform-default (Livepeer Direct) members bill their own owner wallet;
 * merchant end-users bill `eu_{end_users.id}` (live) or `sbx_eu_{id}` (sandbox).
 *
 * Pass `stripeLivemode` when settling a Connect webhook so prepaid credits land
 * on the payment plane's wallet even if the operator already switched planes.
 * Pass `billingMode` when settling a Connect top-up so prepaid credits stay on
 * the `eu_` / `sbx_eu_` wallet even if the operator already switched the app to
 * `owner_rollup` (Connect `acct_` may still match while identity would otherwise
 * re-resolve onto the owner bare id).
 */
export async function resolveOpenMeterBillingIdentity(input: {
  clientId: string;
  externalUserId: string;
  /** Override active `app_billing_config.stripeLivemode` (Connect settlement). */
  stripeLivemode?: boolean;
  /** Override active `app_billing_config.billingMode` (Connect settlement). */
  billingMode?: "owner_rollup" | "merchant";
}): Promise<ResolvedBillingIdentity> {
  const externalUserId = input.externalUserId.trim();
  if (!externalUserId) {
    throw new Error("externalUserId is required");
  }
  const clientId = input.clientId.trim();
  const loaded = await loadAppIdentity(clientId);
  const app =
    loaded &&
    (input.billingMode || typeof input.stripeLivemode === "boolean")
      ? {
          ...loaded,
          ...(input.billingMode ? { billingMode: input.billingMode } : {}),
          ...(typeof input.stripeLivemode === "boolean"
            ? { stripeLivemode: input.stripeLivemode }
            : {}),
        }
      : loaded;
  return getIdentityCache().get(
    identityCacheKey({ clientId, externalUserId, app }),
    () =>
      resolveOpenMeterBillingIdentityUncached({
        clientId,
        externalUserId,
        app,
      }),
  );
}

async function resolveOpenMeterBillingIdentityUncached(input: {
  clientId: string;
  externalUserId: string;
  app: AppIdentityRow | null;
  /**
   * When true, `externalUserId` is already the integrator id remapped from a
   * canonical `eu_{end_users.id}` / `sbx_eu_{id}` key — do not remap again.
   */
  resolvedFromEndUserKey?: boolean;
}): Promise<ResolvedBillingIdentity> {
  const externalUserId = input.externalUserId;
  const app = input.app;

  // Canonical `eu_{end_users.id}` / `sbx_eu_{id}` remaps to the integrator
  // id so findOrCreate does not provision a shadow wallet. The prefix is not
  // the source of truth: only a UUID suffix can be a primary key, the row
  // must belong to this app, and the plane comes from `app.stripeLivemode`
  // (already loaded, including a settlement override) on the resolve below.
  if (!input.resolvedFromEndUserKey && app) {
    const mapped = await remapEndUserCustomerKeyToIntegratorId({
      subject: externalUserId,
      developerAppId: app.developerAppId,
    });
    if (mapped) {
      return resolveOpenMeterBillingIdentityUncached({
        clientId: input.clientId,
        externalUserId: mapped,
        app,
        resolvedFromEndUserKey: true,
      });
    }
  }

  if (!app) {
    // Fall back: treat input clientId as public id (tests / scripts).
    // Only wire `owner:{id}` marks owners here — bare UUIDs are common end-user ids.
    if (isOwnerWireSubject(externalUserId)) {
      const ownerUserId = parseOwnerCustomerKey(externalUserId)!;
      return platformUserIdentity({
        platformUserId: ownerUserId,
        isOwner: true,
        publicClientId: input.clientId.trim(),
        developerAppId: input.clientId.trim(),
        actorExternalUserId: ownerUserId,
      });
    }
    // Without a real app row we cannot mint an end_users id — keep the legacy
    // compound key as both payer and actor so scripts/tests still resolve.
    const legacyKey = buildOpenMeterCustomerKey(
      input.clientId.trim(),
      externalUserId,
    );
    return endUserIdentity({
      payerCustomerKey: legacyKey,
      payerKind: "end_user",
      sharesOwnerCostRail: false,
      actorEndUserId: externalUserId,
      actorExternalUserId: externalUserId,
      publicClientId: input.clientId.trim(),
      developerAppId: input.clientId.trim(),
      legacyCompoundCustomerKey: legacyKey,
    });
  }

  if (isOwnerWireSubject(externalUserId)) {
    const ownerUserId = parseOwnerCustomerKey(externalUserId)!;
    // `owner:{id}` is the cost-rail wallet for this app's owner (or any
    // Explorer on the platform-default app). Anywhere else it is a foreign
    // prepaid customer — wallet reads and top-up grants must not land there.
    assertOwnerWireSubjectBound({
      ownerUserId,
      appOwnerId: app.ownerId,
      isPlatformDefault: app.isPlatformDefault,
      publicClientId: app.publicClientId,
    });
    return platformUserIdentity({
      platformUserId: ownerUserId,
      isOwner: true,
      publicClientId: app.publicClientId,
      developerAppId: app.developerAppId,
      actorExternalUserId: ownerUserId,
    });
  }

  const normalized = normalizePlatformUserId(externalUserId);
  if (app.ownerId && normalized === app.ownerId) {
    return platformUserIdentity({
      platformUserId: app.ownerId,
      isOwner: true,
      publicClientId: app.publicClientId,
      developerAppId: app.developerAppId,
      actorExternalUserId: app.ownerId,
    });
  }

  // Explorer / personal network keys on Livepeer Direct: each platform user
  // bills their own owner wallet (Owner Starter), not the admin app owner.
  // Only a real platform user has that wallet: any other id would meter to an
  // owner key no customer holds, or onto a user whose id it happens to equal.
  if (app.isPlatformDefault) {
    await assertPlatformUserExists(normalized, app.publicClientId);
    return platformUserIdentity({
      platformUserId: normalized,
      isOwner: true,
      publicClientId: app.publicClientId,
      developerAppId: app.developerAppId,
      actorExternalUserId: normalized,
    });
  }

  const actorIds = await resolveEndUserActorIds({
    developerAppId: app.developerAppId,
    publicClientId: app.publicClientId,
    externalUserId,
  });

  if (app.billingMode !== "merchant" && app.ownerId) {
    return endUserIdentity({
      payerCustomerKey: buildOwnerCustomerKey(app.ownerId),
      payerKind: "platform_user",
      payerPlatformUserId: app.ownerId,
      sharesOwnerCostRail: true,
      actorEndUserId: actorIds.actorEndUserId,
      actorExternalUserId: externalUserId,
      publicClientId: app.publicClientId,
      developerAppId: app.developerAppId,
      legacyCompoundCustomerKey: actorIds.legacyCompoundCustomerKey,
    });
  }

  const payerCustomerKey = app.stripeLivemode
    ? actorIds.endUserCustomerKey
    : buildSandboxEndUserCustomerKey(actorIds.endUserCustomerKey);

  return endUserIdentity({
    payerCustomerKey,
    payerKind: "end_user",
    sharesOwnerCostRail: false,
    actorEndUserId: actorIds.actorEndUserId,
    actorExternalUserId: externalUserId,
    publicClientId: app.publicClientId,
    developerAppId: app.developerAppId,
    legacyCompoundCustomerKey: actorIds.legacyCompoundCustomerKey,
  });
}

/**
 * Keys to look up for an app-user in OpenMeter. Identity first (`eu_…` /
 * `sbx_eu_…`); compound fallback when identity cannot be resolved.
 */
export async function resolveAppUserOpenMeterLookupKeys(input: {
  clientId: string;
  externalUserId: string;
}): Promise<string[]> {
  const clientId = input.clientId.trim();
  const externalUserId = input.externalUserId.trim();
  if (!clientId || !externalUserId) {
    return [];
  }
  try {
    const identity = await resolveOpenMeterBillingIdentity({
      clientId,
      externalUserId,
    });
    return appUserOpenMeterLookupKeys(identity);
  } catch {
    return [buildOpenMeterCustomerKey(clientId, externalUserId)];
  }
}

/**
 * Map `eu_{end_users.id}` / `sbx_eu_{id}` → integrator `external_user_id`
 * for this app. One primary-key read.
 *
 * Returns null without a query when {@link parseEndUserCustomerKey} does not
 * yield a UUID (`eu_billing_1`, `eu_tenant`). Returns null when the row is
 * missing, has no external id, or belongs to another app — the caller keeps
 * the original subject. A database error propagates: swallowing it and
 * provisioning that subject creates a shadow `end_users` row.
 *
 * Does not read OpenMeter customer metadata or `billing_customers`, and does
 * not infer live vs sandbox from the prefix.
 */
async function remapEndUserCustomerKeyToIntegratorId(input: {
  subject: string;
  developerAppId: string;
}): Promise<string | null> {
  const endUserRowId = parseEndUserCustomerKey(input.subject);
  if (!endUserRowId || !isEndUserRowId(endUserRowId)) {
    return null;
  }
  const rows = await db
    .select({
      appId: endUsers.appId,
      externalUserId: endUsers.externalUserId,
    })
    .from(endUsers)
    .where(eq(endUsers.id, endUserRowId.toLowerCase()))
    .limit(1);
  const row = rows[0];
  const externalUserId = row?.externalUserId?.trim() || "";
  if (!row || row.appId !== input.developerAppId || !externalUserId) {
    return null;
  }
  return externalUserId;
}

/** True when this external user id is the owner of the given app. */
export async function isAppOwnerExternalUser(input: {
  clientId: string;
  externalUserId: string;
}): Promise<boolean> {
  const resolved = await resolveOpenMeterBillingIdentity(input);
  return resolved.isOwner;
}

/**
 * Thrown when an app retail subscription mutation targets the shared owner
 * wallet (ADR: an owner is never subscribed to a plan on an app they own).
 */
export class AppUserOwnerWalletMutationError extends Error {
  readonly code = "owner_wallet_not_app_user" as const;

  constructor(
    message = "App retail subscription mutations cannot target the owner wallet; use Owner Paid billing APIs",
  ) {
    super(message);
    this.name = "AppUserOwnerWalletMutationError";
  }
}

/**
 * Thrown when an id on the platform-default app is not a platform user. That
 * app bills each member's own owner wallet, which only a `users` row has.
 */
export class UnknownPlatformUserError extends Error {
  readonly code = "unknown_platform_user" as const;

  constructor(userId: string, publicClientId: string) {
    super(`${userId} is not a platform user, so it has no wallet on ${publicClientId}`);
    this.name = "UnknownPlatformUserError";
  }
}

async function assertPlatformUserExists(userId: string, publicClientId: string): Promise<void> {
  const found = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!found[0]) {
    throw new UnknownPlatformUserError(userId, publicClientId);
  }
}

/**
 * Thrown when `owner:{users.id}` names a platform user who is not this app's
 * owner (and the app is not the platform-default Explorer surface). Callers
 * must not resolve that subject onto the foreign prepaid wallet.
 */
export class UnboundOwnerWireSubjectError extends Error {
  readonly code = "unbound_owner_wire_subject" as const;

  constructor(
    ownerUserId: string,
    publicClientId: string,
    message = `owner:${ownerUserId} is not the billing owner for ${publicClientId}`,
  ) {
    super(message);
    this.name = "UnboundOwnerWireSubjectError";
  }
}

/**
 * Accept `owner:{id}` only for this app's owner, or for any Explorer when the
 * app is the platform default. Pure so the bind rule can be tested without a
 * database; {@link resolveOpenMeterBillingIdentity} calls it before returning
 * a platform wallet.
 */
export function assertOwnerWireSubjectBound(input: {
  ownerUserId: string;
  appOwnerId: string | null;
  isPlatformDefault: boolean;
  publicClientId: string;
}): void {
  if (input.isPlatformDefault || input.ownerUserId === input.appOwnerId) {
    return;
  }
  throw new UnboundOwnerWireSubjectError(
    input.ownerUserId,
    input.publicClientId,
  );
}

/**
 * Sync reject for explicit `owner:{users.id}` wire subjects (no DB required).
 */
export function rejectOwnerWireRetailSubject(externalUserId: string): void {
  if (isOwnerWireSubject(externalUserId.trim())) {
    throw new AppUserOwnerWalletMutationError();
  }
}

/**
 * Reject app-user retail plan checkout/change/cancel/resume when the path
 * externalUserId resolves to the shared owner wallet. Without this guard,
 * M2M callers can cancel or replace the platform Owner Paid subscription, or
 * park the owner customer on the free billing profile during Checkout.
 */
export async function assertAppUserRetailBillingSubject(input: {
  clientId: string;
  externalUserId: string;
}): Promise<void> {
  rejectOwnerWireRetailSubject(input.externalUserId);
  const identity = await resolveOpenMeterBillingIdentity(input);
  if (identity.payerKind === "platform_user" || identity.sharesOwnerCostRail) {
    throw new AppUserOwnerWalletMutationError();
  }
}

/**
 * List distinct platform owner ids for the given developer apps (for migration).
 */
export async function listOwnerIdsForDeveloperApps(
  developerAppIds: string[],
): Promise<string[]> {
  const unique = [...new Set(developerAppIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return [];
  }
  const rows = await db
    .select({ ownerId: developerApps.ownerId })
    .from(developerApps)
    .where(inArray(developerApps.id, unique));
  return [...new Set(rows.map((r) => r.ownerId).filter(Boolean))];
}
