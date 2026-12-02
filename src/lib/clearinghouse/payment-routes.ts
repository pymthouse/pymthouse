/**
 * Clearinghouse payment routes: where a payer's prepaid USD lands in M4.
 *
 * - End users: an allocation of actor `eu_{end_users.id}` in the app owner's
 *   tenant, allotted through the router when the user first needs one (their
 *   first top-up, or their first router token). An app's backend (M2M) or the
 *   backfill script may still register a route naming an allocation of its own.
 * - Owner wallets (`owner:<users.id>`): grant only, in the app owner's tenant,
 *   which the owner's first top-up on a plane makes (owner-tenants.ts).
 *
 * The tenant is always the app owner's for the payment's Stripe plane
 * (docs/adr-owner-tenants.md). An end user on a plane with no tenant is refused,
 * so a sandbox payment can never fund the live grant.
 * Re-registering replaces the route; payments already created keep the ids
 * their Stripe metadata pinned.
 */
import { and, eq, isNull, ne, or } from "drizzle-orm";

import { db } from "@/db/index";
import { clearinghousePaymentRoutes as routes } from "@/db/schema";
import {
  loadAppBalanceBinding,
  tenantForPlane,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import { m4Client, type M4Port } from "@/lib/clearinghouse/m4-client";
import { allotEndUser, type EndUserAllocation } from "@/lib/clearinghouse/end-user-allocations";
import { ensureOwnerTenant, OwnerTenantError } from "@/lib/clearinghouse/owner-tenants";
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
  | "clearinghouse_unavailable";

const STATUS: Record<PaymentRouteErrorCode, number> = {
  app_not_found: 404,
  tenant_unbound: 409,
  invalid_request: 400,
  actor_mismatch: 422,
  actor_revoked: 422,
  allocation_in_use: 409,
  clearinghouse_unavailable: 503,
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
   * allocation in the same tenant), in one statement, and answer the route stored
   * afterwards: this one, or the one another writer registered first.
   */
  adopt(route: PaymentRoute): Promise<PaymentRoute>;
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
      const [written] = await db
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
          // Only a route that is not current is replaced: no allocation, or a stale tenant.
          setWhere: or(isNull(routes.actorId), isNull(routes.allocationId), ne(routes.tenantId, route.tenantId)),
        })
        .returning();
      if (written) return written;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new PaymentRouteError("allocation_in_use", "That allocation already routes another payer on this plane");
      }
      throw err;
    }
    const current = await drizzlePaymentRoutes.find(route.appId, route.payerId, route.livemode);
    if (!current) throw new Error("payment route adopt found neither its row nor the one it yielded to");
    return current;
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
  return writeVerifiedRoute(input, deps, (route) => deps.repository.upsert(route));
}

/**
 * Verify at M4 that the actor holds the allocation in the app's tenant, store the route
 * with `write`, and stamp the stored route's grant on the payer's OpenMeter customer.
 */
async function writeVerifiedRoute(
  input: RouteRegistration,
  deps: RouteRegistrationDeps,
  write: (route: PaymentRoute) => Promise<PaymentRoute>,
): Promise<RegisteredRoute> {
  const binding = requireTenant(await deps.loadBinding(input.app), input.livemode);
  const externalUserId = requireId("externalUserId", input.externalUserId);
  if (externalUserId.startsWith(OWNER_PAYER_PREFIX)) {
    throw new PaymentRouteError("invalid_request", "Owner wallets fund the grant only and take no allocation route");
  }
  const actorId = requireId("actor_id", input.actorId);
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
 * The end user's route on the plane, in the app owner's tenant: the one registered, or
 * a new allocation allotted through the router and registered (verified at M4 and
 * stamped on OpenMeter as `registerEndUserRoute` does). 503 while the router cannot
 * allot; 409 `tenant_unbound` never, since the owner's tenant is made as needed.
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
  const existing = await currentRoute(binding.appId, payerId, livemode, tenantForPlane(binding, livemode), deps);
  if (existing) return existing;
  let allocation: EndUserAllocation;
  try {
    allocation = await deps.allot({ appId: binding.appId, ownerId: binding.ownerId, externalUserId: payerId, livemode });
  } catch (err) {
    if (err instanceof OwnerTenantError) throw new PaymentRouteError("clearinghouse_unavailable", err.message);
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
  // allotted or verified wins, and is the route answered.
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
    (candidate) => deps.repository.adopt(candidate),
  );
  return route;
}

/**
 * Make a router-allotted allocation the user's route on the plane, unless they already
 * have a current one (an app may register its own). Registered as `registerEndUserRoute`
 * does: verified at M4 and stamped on OpenMeter.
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
  /** The app owner's tenant for a plane, made the first time it is needed. */
  ownerTenant: (ownerId: string, livemode: boolean) => Promise<{ tenantId: string }>;
  /** The end user's route on a plane, allotted the first time it is needed. */
  endUserRoute: (binding: AppBalanceBinding, externalUserId: string, livemode: boolean) => Promise<PaymentRoute>;
};

const defaultCheckoutDeps: CheckoutRouteDeps = {
  loadBinding: loadAppBalanceBinding,
  repository: drizzlePaymentRoutes,
  ownerTenant: ensureOwnerTenant,
  endUserRoute: ensureEndUserRoute,
};

async function ownerTenantOf(binding: AppBalanceBinding, livemode: boolean, deps: CheckoutRouteDeps): Promise<string> {
  const bound = tenantForPlane(binding, livemode);
  if (bound) return bound;
  try {
    return (await deps.ownerTenant(binding.ownerId, livemode)).tenantId;
  } catch (err) {
    if (err instanceof OwnerTenantError) throw new PaymentRouteError("clearinghouse_unavailable", err.message);
    throw err;
  }
}

/** The grant-only route an owner wallet top-up funds, in the app owner's tenant for the plane. */
async function ensureOwnerRoute(
  binding: AppBalanceBinding,
  ownerUserId: string,
  livemode: boolean,
  deps: CheckoutRouteDeps,
): Promise<PaymentRoute> {
  const payerId = ownerPayerId(requireId("ownerUserId", ownerUserId));
  const tenantId = await ownerTenantOf(binding, livemode, deps);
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

/**
 * Stripe metadata that pins where a new prepaid payment will be credited.
 * OpenMeter apps get the legacy authority. M4 apps get the route's ids; an end
 * user without one is allotted one first, and refused before any charge (503)
 * while the router cannot allot.
 */
export async function prepaidPaymentMetadata(
  input: { app: string; payer: { ownerUserId: string } | { externalUserId: string }; livemode: boolean },
  deps: CheckoutRouteDeps = defaultCheckoutDeps,
): Promise<Record<string, string>> {
  const binding = await deps.loadBinding(input.app);
  if (binding?.authority !== "m4") {
    return openMeterPrepaidMetadata();
  }
  let pinned: PinnedRoute;
  if ("ownerUserId" in input.payer) {
    const route = await ensureOwnerRoute(binding, input.payer.ownerUserId, input.livemode, deps);
    pinned = { purpose: "developer_grant_funding", ...route, actorId: null, allocationId: null };
  } else {
    const route = await deps.endUserRoute(binding, input.payer.externalUserId.trim(), input.livemode);
    pinned = { purpose: "end_user_prepaid", ...route };
  }
  return m4PrepaidMetadata(pinned);
}
