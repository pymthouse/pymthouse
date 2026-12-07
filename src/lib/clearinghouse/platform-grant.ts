/**
 * The platform grant (docs/adr-app-tenants.md, "Platform promo"): the platform default app's grant on its
 * plane, which holds builders' own accounts. The PymtHouse admin also manages promotional money in it:
 * - funds it from the platform's own money, with no payment (`fund`);
 * - moves promo from it into a builder's allocation: their starter credit, or a customer-service credit.
 *
 * Every operation is recorded in the promo ledger before the clearinghouse is asked, under an operation
 * ref derived only from the entry, so a repeat after a crash replays and never pays twice. A draw is
 * refused when promo is short, so a payer's own money in the grant is never spent on promo.
 */
import { createHash, randomUUID } from "node:crypto";

import { loadAppBalanceBinding, loadAppLivemode, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { builderAccountApp, type BuilderAccountApp } from "@/lib/clearinghouse/builder-account";
import { ensureAppTenant, AppTenantError } from "@/lib/clearinghouse/app-tenants";
import type { M4Failure, M4Grant, M4Port, M4Result } from "@/lib/clearinghouse/m4-client";
import { m4Client } from "@/lib/clearinghouse/m4-client";
import { buildOperationRef, operationRefPlane } from "@/lib/clearinghouse/operation-refs";
import { ensureEndUserRoute, PaymentRouteError, type PaymentRoute } from "@/lib/clearinghouse/payment-routes";
import {
  drizzlePromoLedger,
  type PromoEntry,
  type PromoLedger,
  type PromoTotals,
} from "@/lib/clearinghouse/platform-promo-ledger";

export type PlatformGrantErrorCode =
  | "not_on_clearinghouse"
  | "no_plane"
  | "insufficient_promo"
  | "key_reused"
  | "refused"
  | "unavailable";

const STATUS: Record<PlatformGrantErrorCode, number> = {
  not_on_clearinghouse: 409,
  no_plane: 409,
  insufficient_promo: 409,
  key_reused: 409,
  refused: 422,
  unavailable: 503,
};

export class PlatformGrantError extends Error {
  readonly status: number;
  constructor(
    readonly code: PlatformGrantErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlatformGrantError";
    this.status = STATUS[code];
  }
}

export type PlatformGrantDeps = {
  builderAccountApp: () => Promise<BuilderAccountApp | null>;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  livemode: (appId: string) => Promise<boolean | null>;
  /** The app's tenant on the plane, made on first need. */
  tenant: (app: { appId: string; ownerId: string }, livemode: boolean) => Promise<{ tenantId: string }>;
  /** The payer's allocation route in the app's tenant, allotted on first need. */
  route: (binding: AppBalanceBinding, payerId: string, livemode: boolean) => Promise<PaymentRoute>;
  m4: Pick<M4Port, "fundGrant" | "fundAllocation" | "getGrant">;
  ledger: PromoLedger;
  newId: () => string;
};

export const defaultPlatformGrantDeps: PlatformGrantDeps = {
  builderAccountApp,
  loadBinding: loadAppBalanceBinding,
  livemode: loadAppLivemode,
  tenant: (app, livemode) => ensureAppTenant(app, livemode),
  route: (binding, payerId, livemode) => ensureEndUserRoute(binding, payerId, livemode),
  m4: m4Client,
  ledger: drizzlePromoLedger,
  newId: randomUUID,
};

/** An app's grant on its plane: the platform default app's, or any app's. */
type PlatformGrant = { binding: AppBalanceBinding; livemode: boolean };

async function platformGrant(deps: PlatformGrantDeps): Promise<PlatformGrant> {
  const app = await deps.builderAccountApp();
  if (!app) throw new PlatformGrantError("unavailable", "There is no platform default app");
  const binding = await deps.loadBinding(app.developerAppId);
  if (binding?.authority !== "m4") {
    throw new PlatformGrantError("not_on_clearinghouse", "The platform default app is not on the clearinghouse yet");
  }
  const livemode = await deps.livemode(app.developerAppId);
  if (livemode === null) {
    throw new PlatformGrantError("no_plane", "The platform default app has no billing configuration, so no Stripe plane");
  }
  return { binding, livemode };
}

async function tenantOf(grant: PlatformGrant, deps: PlatformGrantDeps): Promise<string> {
  try {
    return (await deps.tenant({ appId: grant.binding.appId, ownerId: grant.binding.ownerId }, grant.livemode)).tenantId;
  } catch (err) {
    if (err instanceof AppTenantError) throw new PlatformGrantError("unavailable", err.message);
    throw err;
  }
}

/** An opaque, colon-free id for a ref: the same input always gives the same id. */
function refId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 40);
}

/** A repeat must ask for the same thing: a key reused for another amount or payer is refused. */
function assertRepeatOf(entry: PromoEntry, amountUsdMicros: bigint, payerId: string | null): void {
  if (entry.amountUsdMicros !== amountUsdMicros || entry.payerId !== payerId) {
    throw new PlatformGrantError("key_reused", "This key was already used for another amount or payer");
  }
}

/** Settle the entry by the clearinghouse's answer. A transient failure leaves it pending for a retry. */
async function settle(entry: PromoEntry, failure: M4Failure | null, deps: PlatformGrantDeps): Promise<PromoEntry> {
  if (!failure) {
    await deps.ledger.settle(entry.id, "applied", null);
    return { ...entry, status: "applied", lastError: null };
  }
  if (failure.kind === "transient") {
    throw new PlatformGrantError("unavailable", `The clearinghouse did not confirm it; it will be retried: ${failure.detail}`);
  }
  await deps.ledger.settle(entry.id, "failed", failure.detail);
  throw new PlatformGrantError("refused", `The clearinghouse refused it: ${failure.detail}`);
}

async function applyFund(entry: PromoEntry, grant: PlatformGrant, deps: PlatformGrantDeps): Promise<PromoEntry> {
  const tenantId = await tenantOf(grant, deps);
  const result = await deps.m4.fundGrant(tenantId, entry.amountUsdMicros, entry.operationRef);
  return settle(entry, result.kind === "applied" ? null : result, deps);
}

type Allocation = { tenantId: string; actorId: string; allocationId: string };

/** The payer's allocation in the platform grant, allotted on first need. */
async function allocationOf(grant: PlatformGrant, payerId: string, deps: PlatformGrantDeps): Promise<Allocation> {
  let route: PaymentRoute;
  try {
    route = await deps.route(grant.binding, payerId, grant.livemode);
  } catch (err) {
    if (!(err instanceof PaymentRouteError)) throw err;
    if (err.code === "clearinghouse_unavailable") throw new PlatformGrantError("unavailable", err.message);
    // The payer's allocation cannot be had automatically (already allotted elsewhere, revoked, rebound…).
    throw new PlatformGrantError("refused", `The payer's allocation could not be had: ${err.message}`);
  }
  if (!route.actorId || !route.allocationId) throw new PlatformGrantError("unavailable", "The payer has no allocation yet");
  return { tenantId: route.tenantId, actorId: route.actorId, allocationId: route.allocationId };
}

async function applyDraw(entry: PromoEntry, grant: PlatformGrant, deps: PlatformGrantDeps): Promise<PromoEntry> {
  if (!entry.payerId) throw new Error("A promo draw names its payer");
  const allocation = await allocationOf(grant, entry.payerId, deps);
  const result = await deps.m4.fundAllocation(
    allocation.tenantId,
    allocation.actorId,
    allocation.allocationId,
    entry.amountUsdMicros,
    entry.operationRef,
  );
  return settle(entry, result.kind === "applied" ? null : result, deps);
}

/** Throw the clearinghouse's refusal or transient failure as a PlatformGrantError. */
function assertApplied<T>(result: M4Result<T>, what: string): void {
  if (result.kind === "applied") return;
  if (result.kind === "transient") {
    throw new PlatformGrantError("unavailable", `The clearinghouse did not confirm ${what}; it will be retried: ${result.detail}`);
  }
  throw new PlatformGrantError("refused", `The clearinghouse refused ${what}: ${result.detail}`);
}

/** A move of a payer's own money out of OpenMeter: the refs of both legs derive from the migration row. */
export type CreditMove = { payerId: string; amountUsdMicros: bigint; migrationId: string };

/**
 * Move a payer's own money from their OpenMeter wallet into their builder account: fund the platform
 * grant with it, then their allocation. Not promo: the platform already holds this money, paid by the
 * payer.
 */
export async function moveIntoBuilderAccount(input: CreditMove, deps: PlatformGrantDeps = defaultPlatformGrantDeps): Promise<void> {
  await moveIntoAllocation(await platformGrant(deps), input, deps);
}

/**
 * Move a user's own money from their OpenMeter wallet for an app into their allocation in that app's
 * tenant on `livemode`'s plane: fund the app's grant with it, then the allocation. The plane is the
 * caller's, fixed when the move began. Its errors are `PlatformGrantError`s, as for the platform's grant.
 */
export async function moveIntoAppAllocation(
  app: { appId: string; livemode: boolean },
  input: CreditMove,
  deps: PlatformGrantDeps = defaultPlatformGrantDeps,
): Promise<void> {
  const binding = await deps.loadBinding(app.appId);
  if (binding?.authority !== "m4") {
    throw new PlatformGrantError("not_on_clearinghouse", `App ${app.appId} is not on the clearinghouse`);
  }
  await moveIntoAllocation({ binding, livemode: app.livemode }, input, deps);
}

/** Both legs are idempotent by refs derived from the migration's row, so a retry repeats them. */
async function moveIntoAllocation(grant: PlatformGrant, input: CreditMove, deps: PlatformGrantDeps): Promise<void> {
  const plane = operationRefPlane(grant.livemode);
  const ref = (kind: "migration-grant" | "migration-alloc") =>
    buildOperationRef({ kind, plane, scope: "om", id: input.migrationId });
  assertApplied(await deps.m4.fundGrant(await tenantOf(grant, deps), input.amountUsdMicros, ref("migration-grant")), "the grant");
  const allocation = await allocationOf(grant, input.payerId, deps);
  assertApplied(
    await deps.m4.fundAllocation(
      allocation.tenantId,
      allocation.actorId,
      allocation.allocationId,
      input.amountUsdMicros,
      ref("migration-alloc"),
    ),
    "the allocation",
  );
}

/** Fund the platform grant from the platform's own money. `key` makes a repeat the same fund. */
export async function fundPlatformGrant(
  input: { amountUsdMicros: bigint; key: string; note: string; adminId: string },
  deps: PlatformGrantDeps = defaultPlatformGrantDeps,
): Promise<PromoEntry> {
  const grant = await platformGrant(deps);
  const plane = operationRefPlane(grant.livemode);
  const entry = await deps.ledger.openFund({
    id: deps.newId(),
    livemode: grant.livemode,
    kind: "fund",
    payerId: null,
    amountUsdMicros: input.amountUsdMicros,
    operationRef: buildOperationRef({ kind: "promo-grant", plane, scope: "platform", id: refId(input.adminId, input.key) }),
    note: input.note,
    createdBy: input.adminId,
  });
  assertRepeatOf(entry, input.amountUsdMicros, null);
  return entry.status === "pending" ? applyFund(entry, grant, deps) : entry;
}

export type PromoDraw =
  | { kind: "starter"; payerId: string; amountUsdMicros: bigint }
  | { kind: "credit"; payerId: string; amountUsdMicros: bigint; key: string; note: string; adminId: string }
  | { kind: "migration"; payerId: string; amountUsdMicros: bigint; migrationId: string };

/** What identifies a draw in its operation ref, and what its ledger entry records. */
function drawIdentity(draw: PromoDraw): { id: string; note: string | null; createdBy: string | null } {
  switch (draw.kind) {
    case "starter":
      return { id: refId(draw.payerId), note: null, createdBy: null };
    case "credit":
      return { id: refId(draw.adminId, draw.payerId, draw.key), note: draw.note, createdBy: draw.adminId };
    case "migration":
      return { id: draw.migrationId, note: "Free credit moved from OpenMeter", createdBy: null };
  }
}

/**
 * Move promo from the platform grant into a default-app user's allocation: a builder's starter credit
 * (once per plane), a customer-service credit (`key` makes a repeat the same credit), or the free credit
 * of an OpenMeter wallet being moved (once per migration row).
 */
export async function drawPlatformPromo(
  draw: PromoDraw,
  deps: PlatformGrantDeps = defaultPlatformGrantDeps,
): Promise<PromoEntry> {
  const grant = await platformGrant(deps);
  const plane = operationRefPlane(grant.livemode);
  const { id, note, createdBy } = drawIdentity(draw);
  const reservation = await deps.ledger.reserveDraw({
    id: deps.newId(),
    livemode: grant.livemode,
    kind: draw.kind,
    payerId: draw.payerId,
    amountUsdMicros: draw.amountUsdMicros,
    operationRef: buildOperationRef({ kind: "promo-alloc", plane, scope: draw.kind, id }),
    note,
    createdBy,
  });
  if (reservation.kind === "insufficient") {
    throw new PlatformGrantError(
      "insufficient_promo",
      `The platform grant has ${reservation.availableUsdMicros} USD micros of promo left; fund it first`,
    );
  }
  const { entry } = reservation;
  // A starter credit is once per builder: its amount is the one first reserved, whatever the setting is now.
  if (draw.kind !== "starter") assertRepeatOf(entry, draw.amountUsdMicros, draw.payerId);
  return entry.status === "pending" ? applyDraw(entry, grant, deps) : entry;
}

export type PlatformGrantView = {
  livemode: boolean;
  tenantId: string;
  /** Null when the clearinghouse could not be read now: unknown, never $0. */
  grant: M4Grant | null;
  promo: PromoTotals;
};

/** The platform grant on its plane, with what promo was funded, drawn and is left. */
export async function readPlatformGrant(deps: PlatformGrantDeps = defaultPlatformGrantDeps): Promise<PlatformGrantView> {
  const grant = await platformGrant(deps);
  const tenantId = await tenantOf(grant, deps);
  const [read, promo] = await Promise.all([deps.m4.getGrant(tenantId), deps.ledger.totals(grant.livemode)]);
  return { livemode: grant.livemode, tenantId, grant: read.kind === "applied" ? read.value : null, promo };
}

export type PromoRetryResult = { applied: number; failed: number; stillPending: number };

/** Ask the clearinghouse again for entries it never confirmed (same refs, so nothing is paid twice). */
export async function retryPendingPromo(
  limit: number,
  deps: PlatformGrantDeps = defaultPlatformGrantDeps,
): Promise<PromoRetryResult> {
  const grant = await platformGrant(deps);
  const result: PromoRetryResult = { applied: 0, failed: 0, stillPending: 0 };
  for (const entry of await deps.ledger.pending(limit)) {
    if (entry.livemode !== grant.livemode) {
      result.stillPending += 1;
      continue;
    }
    try {
      await (entry.kind === "fund" ? applyFund(entry, grant, deps) : applyDraw(entry, grant, deps));
      result.applied += 1;
    } catch (err) {
      if (!(err instanceof PlatformGrantError)) throw err;
      if (err.code === "refused") result.failed += 1;
      else result.stillPending += 1;
    }
  }
  return result;
}
