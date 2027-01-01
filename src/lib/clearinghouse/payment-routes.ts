/**
 * Clearinghouse payment routes: where a payer's prepaid USD lands in M4.
 *
 * - End users: an allocation of actor `eu_{end_users.id}` in the app's
 *   tenant, allotted through the router when the user first needs one (their
 *   first top-up, or their first router token). An app's backend (M2M) or the
 *   backfill script may still register a route naming an allocation of its own.
 * - Owner wallets (`owner:<users.id>`): grant only, in the app's tenant, which
 *   the owner's first top-up for the app on a plane makes (app-tenants.ts).
 *
 * The tenant is always the app's own for the payment's Stripe plane, operated by
 * its owner (docs/adr-app-tenants.md). An end user on a plane with no tenant is refused,
 * so a sandbox payment can never fund the live grant.
 * Re-registering replaces the route; payments already created keep the ids
 * their Stripe metadata pinned.
 */
import { and, eq, isNull, ne, or } from "drizzle-orm";

import { db } from "@/db/index";
import { clearinghousePaymentRoutes as routes } from "@/db/schema";
import {
  loadAppBalanceBinding,
  lockPlaneTenant,
  tenantForPlane,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import { isRetiredOwnerActor } from "@/lib/clearinghouse/actors";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";
import { testPaymentsFundGrants } from "@/lib/clearinghouse/test-funding";
import { walletMoveStarted } from "@/lib/clearinghouse/wallet-move-state";
import { allotEndUser, EndUserAlreadyAllotted, type EndUserAllocation } from "@/lib/clearinghouse/end-user-allocations";
import { AppTenantError, ensureAppTenant, type TenantApp } from "@/lib/clearinghouse/app-tenants";
import {
  m4PrepaidMetadata,
  openMeterPrepaidMetadata,
  OWNER_PAYER_PREFIX,
  type PinnedRoute,
} from "@/lib/clearinghouse/prepaid-metadata";
import { stampM4GrantOnPayerCustomer } from "@/lib/openmeter/m4-grant-metadata";

export { OWNER_PAYER_PREFIX } from "@/lib/clearinghouse/prepaid-metadata";

export type PaymentRoute = {
  appId: string;
  payerId: string;
  livemode: boolean;
  tenantId: string;
  actorId: string | null;
  allocationId: string | null;
};

export type PaymentRouteErrorCode =
  | "app_not_found"
  | "tenant_unbound"
  | "invalid_request"
  | "actor_mismatch"
  | "actor_revoked"
  | "allocation_in_use"
  | "already_allotted"
  | "tenant_rebound"
  | "clearinghouse_unavailable"
  | "sandbox_funds_short"
  | "test_payment_funds_no_grant"
  | "wallet_moved";

const STATUS: Record<PaymentRouteErrorCode, number> = {
  app_not_found: 404,
  tenant_unbound: 409,
  invalid_request: 400,
  actor_mismatch: 422,
  actor_revoked: 422,
  allocation_in_use: 409,
  already_allotted: 409,
  tenant_rebound: 409,
  clearinghouse_unavailable: 503,
  sandbox_funds_short: 409,
  test_payment_funds_no_grant: 409,
  wallet_moved: 409,
};

export class PaymentRouteError extends Error {
  readonly status: number;
  constructor(
    readonly code: PaymentRouteErrorCode,
    message: string,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export function ownerPayerId(ownerUserId: string): string {
  return `${OWNER_PAYER_PREFIX}${ownerUserId.trim()}`;
}

// --- repository -------------------------------------------------------------

export type PaymentRouteRepository = {
  find(appId: string, payerId: string, livemode: boolean): Promise<PaymentRoute | null>;
  /** Write the route, replacing the payer's route on the plane: an explicit registration. */
  upsert(route: PaymentRoute): Promise<PaymentRoute>;
  /**
   * Write the route unless the payer already has a current one on the plane (an
   * allocation in the plane's tenant), and answer the route stored afterwards: this one,
   * or the one another writer registered first. Null, writing nothing, when the plane is
   * no longer bound to `route.tenantId` (the owner was rebound since it was allotted).
   * The check and the write hold the binding, so a rebind cannot fall between them.
   */
  adopt(route: PaymentRoute): Promise<PaymentRoute | null>;
};

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code
    ?? (err as { cause?: { code?: unknown } })?.cause?.code;
  return code === "23505";
}

export const drizzlePaymentRoutes: PaymentRouteRepository = {
  async find(appId, payerId, livemode) {
    const [row] = await db
      .select()
      .from(routes)
      .where(and(eq(routes.appId, appId), eq(routes.payerId, payerId), eq(routes.livemode, livemode)))
      .limit(1);
    return row ?? null;
  },

  async upsert(route) {
    const now = new Date();
    try {
      const [row] = await db
        .insert(routes)
        .values({ ...route, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [routes.appId, routes.payerId, routes.livemode],
          set: {
            tenantId: route.tenantId,
            actorId: route.actorId,
            allocationId: route.allocationId,
            updatedAt: now,
          },
        })
        .returning();
      return row;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new PaymentRouteError("allocation_in_use", "That allocation already routes another payer on this plane");
      }
      throw err;
    }
  },

  async adopt(route) {
    const now = new Date();
    try {
      return await db.transaction(async (tx) => {
        // Held until commit: the plane stays bound to this tenant while the route is written.
        if ((await lockPlaneTenant(tx, route.appId, route.livemode)) !== route.tenantId) return null;
        const [written] = await tx
          .insert(routes)
          .values({ ...route, createdAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: [routes.appId, routes.payerId, routes.livemode],
            set: {
              tenantId: route.tenantId,
              actorId: route.actorId,
              allocationId: route.allocationId,
              updatedAt: now,
            },
            // Only a route that is not current is replaced: no allocation, or a tenant other
            // than the one the plane is bound to (route.tenantId, checked and held above).
            setWhere: or(isNull(routes.actorId), isNull(routes.allocationId), ne(routes.tenantId, route.tenantId)),
          })
          .returning();
        if (written) return written;
        const [current] = await tx
          .select()
          .from(routes)
          .where(and(eq(routes.appId, route.appId), eq(routes.payerId, route.payerId), eq(routes.livemode, route.livemode)))
          .limit(1);
        if (!current) throw new Error("payment route adopt found neither its row nor the one it yielded to");
        return current;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new PaymentRouteError("allocation_in_use", "That allocation already routes another payer on this plane");
      }
      throw err;
    }
  },
};

// --- registration -----------------------------------------------------------

export type RouteRegistrationDeps = {
  loadBinding: (appOrClientId: string) => Promise<AppBalanceBinding | null>;
  repository: PaymentRouteRepository;
  m4: Pick<M4Port, "getActor">;
  stampGrant: typeof stampM4GrantOnPayerCustomer;
};

export const defaultRouteDeps: RouteRegistrationDeps = {
  loadBinding: loadAppBalanceBinding,
  repository: drizzlePaymentRoutes,
  m4: m4Client,
  stampGrant: stampM4GrantOnPayerCustomer,
};

/** The app and the M4 tenant its `livemode` plane funds; 409 when that plane is unbound. */
function requireTenant(
  binding: AppBalanceBinding | null,
  livemode: boolean,
): { appId: string; tenantId: string } {
  if (!binding) {
    throw new PaymentRouteError("app_not_found", "App not found");
  }
  const tenantId = tenantForPlane(binding, livemode);
  if (!tenantId) {
    throw new PaymentRouteError(
      "tenant_unbound",
      `App is not bound to an M4 clearinghouse tenant for the ${livemode ? "live" : "sandbox"} Stripe plane`,
    );
  }
  return { appId: binding.appId, tenantId };
}

function requireId(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new PaymentRouteError("invalid_request", `${name} is required`);
  }
  return trimmed;
}

export type RegisteredRoute = {
  route: PaymentRoute;
  /** Whether `m4_grant_id` reached the payer's OpenMeter customer. */
  openMeterStamp: "stamped" | "skipped";
};

/**
 * Register (or replace) an end user's route after M4 confirms the actor
 * holds `allocationId` in the app's tenant and it is not revoked.
 */
type RouteRegistration = {
  /** Developer app id or public client id. */
  app: string;
  /** Public client id, for the OpenMeter customer lookup. */
  publicClientId: string;
  externalUserId: string;
  livemode: boolean;
  actorId: string;
  allocationId: string;
};

export async function registerEndUserRoute(
  input: RouteRegistration,
  deps: RouteRegistrationDeps = defaultRouteDeps,
): Promise<RegisteredRoute> {
  return writeVerifiedRoute(input, deps, { write: (route) => deps.repository.upsert(route) });
}

/** How a verified route is stored. */
type RouteWrite = {
  /** Store the route and answer the one stored; null when the plane was rebound off its tenant. */
  write: (route: PaymentRoute) => Promise<PaymentRoute | null>;
  /** The tenant the allocation was allotted in, when it was allotted for this write. */
  allottedIn?: string;
};

function tenantRebound(): PaymentRouteError {
  return new PaymentRouteError("tenant_rebound", "The app's tenant for this plane changed; retry");
}

/**
 * Verify at M4 that the actor holds the allocation in the app's tenant, store the route,
 * and stamp the stored route's grant on the payer's OpenMeter customer. 409
 * `tenant_rebound` when the plane is rebound off the allocation's tenant meanwhile.
 */
async function writeVerifiedRoute(
  input: RouteRegistration,
  deps: RouteRegistrationDeps,
  { write, allottedIn }: RouteWrite,
): Promise<RegisteredRoute> {
  const loaded = await deps.loadBinding(input.app);
  if (allottedIn !== undefined && loaded && allottedIn !== tenantForPlane(loaded, input.livemode)) {
    throw tenantRebound();
  }
  const binding = requireTenant(loaded, input.livemode);
  const externalUserId = requireId("externalUserId", input.externalUserId);
  if (externalUserId.startsWith(OWNER_PAYER_PREFIX)) {
    throw new PaymentRouteError("invalid_request", "Owner wallets fund the grant only and take no allocation route");
  }
  const actorId = requireId("actor_id", input.actorId);
  if (isRetiredOwnerActor(actorId)) {
    throw new PaymentRouteError("invalid_request", "An owner's allocation is their builder account's: it takes no user's route");
  }
  const allocationId = requireId("allocation_id", input.allocationId);

  const actor = await deps.m4.getActor(binding.tenantId, actorId);
  if (actor.kind === "transient") {
    throw new PaymentRouteError("clearinghouse_unavailable", "M4 clearinghouse is unavailable; retry");
  }
  if (actor.kind !== "applied") {
    throw new PaymentRouteError("actor_mismatch", "M4 does not know this actor in the app's tenant");
  }
  const held = actor.value;
  if (held.tenantId !== binding.tenantId || held.actorId !== actorId || held.allocationId !== allocationId) {
    throw new PaymentRouteError("actor_mismatch", "The actor does not hold that allocation in the app's tenant");
  }
  if (held.currency !== "USD") {
    throw new PaymentRouteError("actor_mismatch", "The allocation is not a USD allocation");
  }
  if (held.status === "revoked") {
    throw new PaymentRouteError("actor_revoked", "The actor's allocation is revoked");
  }

  const route = await write({
    appId: binding.appId,
    payerId: externalUserId,
    livemode: input.livemode,
    tenantId: binding.tenantId,
    actorId,
    allocationId,
  });
  if (!route) throw tenantRebound();
  // Best-effort: "skipped" when the payer has no OpenMeter customer yet (or
  // OpenMeter is down); re-registering the same route stamps it later.
  const openMeterStamp = await deps.stampGrant({
    publicClientId: input.publicClientId,
    externalUserId,
    livemode: input.livemode,
    grantId: route.tenantId,
  });
  return { route, openMeterStamp };
}

export type EndUserRouteDeps = RouteRegistrationDeps & {
  allot: (input: { appId: string; ownerId: string; externalUserId: string; livemode: boolean }) => Promise<EndUserAllocation>;
};

export const defaultEndUserRouteDeps: EndUserRouteDeps = {
  ...defaultRouteDeps,
  allot: allotEndUser,
};

/**
 * The end user's route on the plane, in the app's tenant: the one registered, or
 * a new allocation allotted through the router and registered (verified at M4 and
 * stamped on OpenMeter as `registerEndUserRoute` does). 503 while the router cannot
 * allot; 409 `tenant_unbound` never, since the app's tenant is made as needed. When
 * the app is rebound while the user is allotted, it starts once more under the new
 * binding, so a route the backend registered in the new tenant is found; a second
 * rebind is 409 `tenant_rebound`.
 */
export async function ensureEndUserRoute(
  binding: AppBalanceBinding,
  externalUserId: string,
  livemode: boolean,
  deps: EndUserRouteDeps = defaultEndUserRouteDeps,
): Promise<PaymentRoute> {
  const payerId = requireId("externalUserId", externalUserId);
  if (payerId.startsWith(OWNER_PAYER_PREFIX)) {
    throw new PaymentRouteError("invalid_request", "Owner wallets fund the grant only and take no allocation route");
  }
  try {
    return await routeOnPlane(binding, payerId, livemode, deps);
  } catch (err) {
    if (!(err instanceof PaymentRouteError && err.code === "tenant_rebound")) throw err;
    const rebound = await deps.loadBinding(binding.appId);
    if (!rebound) throw new PaymentRouteError("app_not_found", "App not found");
    return routeOnPlane(rebound, payerId, livemode, deps);
  }
}

async function routeOnPlane(
  binding: AppBalanceBinding,
  payerId: string,
  livemode: boolean,
  deps: EndUserRouteDeps,
): Promise<PaymentRoute> {
  const existing = await currentRoute(binding.appId, payerId, livemode, tenantForPlane(binding, livemode), deps);
  if (existing) return existing;
  let allocation: EndUserAllocation;
  try {
    allocation = await deps.allot({ appId: binding.appId, ownerId: binding.ownerId, externalUserId: payerId, livemode });
  } catch (err) {
    if (err instanceof AppTenantError) throw new PaymentRouteError("clearinghouse_unavailable", err.message);
    if (err instanceof EndUserAlreadyAllotted) throw new PaymentRouteError("already_allotted", err.message);
    throw err;
  }
  return routeAllotted(binding.appId, payerId, livemode, allocation, deps);
}

/** The user's route on the plane if it is in `tenantId`; one left in a tenant the owner was rebound from is stale. */
async function currentRoute(
  appId: string,
  payerId: string,
  livemode: boolean,
  tenantId: string | null,
  deps: RouteRegistrationDeps,
): Promise<PaymentRoute | null> {
  const existing = await deps.repository.find(appId, payerId, livemode);
  return existing?.actorId && existing.allocationId && existing.tenantId === tenantId ? existing : null;
}

async function routeAllotted(
  appId: string,
  payerId: string,
  livemode: boolean,
  allocation: EndUserAllocation,
  deps: RouteRegistrationDeps,
): Promise<PaymentRoute> {
  // Adopted, never replaced: a route the app's backend registers while this one is being
  // allotted or verified wins, and is the route answered. Written only while the plane is
  // still bound to the tenant the allocation was allotted in (else 409 `tenant_rebound`).
  const { route } = await writeVerifiedRoute(
    {
      app: appId,
      publicClientId: appId, // an app's id is its public client id
      externalUserId: payerId,
      livemode,
      actorId: allocation.actorId,
      allocationId: allocation.allocationId,
    },
    deps,
    { write: (candidate) => deps.repository.adopt(candidate), allottedIn: allocation.tenantId },
  );
  return route;
}

/**
 * Make a router-allotted allocation the user's route on the plane, unless they already
 * have a current one (an app may register its own). Registered as `registerEndUserRoute`
 * does: verified at M4 and stamped on OpenMeter. 409 `tenant_rebound`, writing nothing,
 * when the plane was rebound off the allocation's tenant.
 */
export async function adoptAllottedRoute(
  appId: string,
  externalUserId: string,
  livemode: boolean,
  allocation: EndUserAllocation,
  deps: RouteRegistrationDeps = defaultRouteDeps,
): Promise<PaymentRoute> {
  const payerId = requireId("externalUserId", externalUserId);
  const existing = await currentRoute(appId, payerId, livemode, allocation.tenantId, deps);
  return existing ?? routeAllotted(appId, payerId, livemode, allocation, deps);
}

// --- payment creation -------------------------------------------------------

export type CheckoutRouteDeps = {
  loadBinding: (appOrClientId: string) => Promise<AppBalanceBinding | null>;
  repository: PaymentRouteRepository;
  /** The app's tenant for a plane, made the first time it is needed. */
  appTenant: (app: TenantApp, livemode: boolean) => Promise<{ tenantId: string }>;
  /** The end user's route on a plane, allotted the first time it is needed. */
  endUserRoute: (binding: AppBalanceBinding, externalUserId: string, livemode: boolean) => Promise<PaymentRoute>;
  /** The grant's unallocated balance, or null when the clearinghouse cannot be read. */
  unallocated: (tenantId: string) => Promise<bigint | null>;
  /** Whether a test-mode payment may fund a grant (staging only). */
  testPaymentsFundGrants: () => boolean;
  /** Whether the owner's OpenMeter wallet has started moving to their builder account. */
  walletMoveStarted: (ownerUserId: string) => Promise<boolean>;
};

const defaultCheckoutDeps: CheckoutRouteDeps = {
  loadBinding: loadAppBalanceBinding,
  repository: drizzlePaymentRoutes,
  appTenant: ensureAppTenant,
  endUserRoute: ensureEndUserRoute,
  unallocated: async (tenantId) => {
    const grant = await m4Client.getGrant(tenantId);
    return grant.kind === "applied" ? grant.value.unallocatedUsdMicros : null;
  },
  testPaymentsFundGrants: () => testPaymentsFundGrants(),
  walletMoveStarted,
};

/**
 * Where test payments fund no grant, a sandbox user's payment moves the owner's funds from the app's sandbox
 * grant into their allocation: refused before any charge when those are short. An owner's test payment
 * would fund nothing, so it is refused too.
 */
async function assertSandboxFunded(
  pinned: PinnedRoute,
  amountUsdMicros: bigint,
  livemode: boolean,
  deps: CheckoutRouteDeps,
): Promise<void> {
  if (livemode || deps.testPaymentsFundGrants()) return;
  if (pinned.purpose === "developer_grant_funding") {
    throw new PaymentRouteError("test_payment_funds_no_grant", "A test payment cannot fund the app's grant");
  }
  const unallocated = await deps.unallocated(pinned.tenantId);
  if (unallocated === null) {
    throw new PaymentRouteError("clearinghouse_unavailable", "The app's sandbox grant cannot be read now");
  }
  if (unallocated < amountUsdMicros) {
    throw new PaymentRouteError(
      "sandbox_funds_short",
      "The app's owner has not put enough in its sandbox grant to cover this test top-up",
    );
  }
}

async function appTenantOf(binding: AppBalanceBinding, livemode: boolean, deps: CheckoutRouteDeps): Promise<string> {
  const bound = tenantForPlane(binding, livemode);
  if (bound) return bound;
  try {
    return (await deps.appTenant({ appId: binding.appId, ownerId: binding.ownerId }, livemode)).tenantId;
  } catch (err) {
    if (err instanceof AppTenantError) throw new PaymentRouteError("clearinghouse_unavailable", err.message);
    throw err;
  }
}

/** The grant-only route an owner wallet top-up funds, in the app's tenant for the plane. */
async function ensureOwnerRoute(
  binding: AppBalanceBinding,
  ownerUserId: string,
  livemode: boolean,
  deps: CheckoutRouteDeps,
): Promise<PaymentRoute> {
  const payerId = ownerPayerId(requireId("ownerUserId", ownerUserId));
  const tenantId = await appTenantOf(binding, livemode, deps);
  const existing = await deps.repository.find(binding.appId, payerId, livemode);
  if (existing?.tenantId === tenantId) return existing;
  return deps.repository.upsert({
    appId: binding.appId,
    payerId,
    livemode,
    tenantId,
    actorId: null,
    allocationId: null,
  });
}

export type PrepaidRouteInput = {
  app: string;
  /** `fundsSandbox`: the owner pays for the app's sandbox grant, whatever the payment's plane. */
  payer: { ownerUserId: string; fundsSandbox?: boolean } | { externalUserId: string };
  livemode: boolean;
  amountUsdMicros: bigint;
};

/**
 * Where a new prepaid payment will be credited, whatever carries the payment.
 * Null for an app still on OpenMeter. An M4 app gets the route's ids; an end
 * user without one is allotted one first, and refused before any charge (503)
 * while the router cannot allot. A test payment is refused before any charge
 * where it could not be credited (assertSandboxFunded). An owner's live payment
 * with `fundsSandbox` pins the app's sandbox tenant (`sandbox_grant_funding`).
 */
export async function pinPrepaidRoute(
  input: PrepaidRouteInput,
  deps: CheckoutRouteDeps = defaultCheckoutDeps,
): Promise<PinnedRoute | null> {
  const binding = await deps.loadBinding(input.app);
  if (binding?.authority !== "m4") {
    // The wallet's figures are frozen once its move starts: credit landing there now would be stranded.
    if ("ownerUserId" in input.payer && (await deps.walletMoveStarted(input.payer.ownerUserId))) {
      throw new PaymentRouteError(
        "wallet_moved",
        "Your wallet is moving to your builder account: top up your builder account instead",
      );
    }
    return null;
  }
  let pinned: PinnedRoute;
  if ("ownerUserId" in input.payer) {
    const crossPlane = input.payer.fundsSandbox === true && input.livemode;
    const route = await ensureOwnerRoute(binding, input.payer.ownerUserId, crossPlane ? false : input.livemode, deps);
    const purpose = crossPlane ? "sandbox_grant_funding" : "developer_grant_funding";
    pinned = { purpose, ...route, actorId: null, allocationId: null };
  } else {
    const route = await deps.endUserRoute(binding, input.payer.externalUserId.trim(), input.livemode);
    pinned = { purpose: "end_user_prepaid", ...route };
  }
  await assertSandboxFunded(pinned, input.amountUsdMicros, input.livemode, deps);
  return pinned;
}

/** Stripe metadata that pins where a new prepaid payment will be credited (pinPrepaidRoute). */
export async function prepaidPaymentMetadata(
  input: PrepaidRouteInput,
  deps: CheckoutRouteDeps = defaultCheckoutDeps,
): Promise<Record<string, string>> {
  const pinned = await pinPrepaidRoute(input, deps);
  return pinned ? m4PrepaidMetadata(pinned) : openMeterPrepaidMetadata();
}
