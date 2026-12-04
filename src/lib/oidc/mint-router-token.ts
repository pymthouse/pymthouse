/**
 * Router tokens (docs/adr-owner-tenants.md, slice 3): access tokens for the worker that
 * runs an app's jobs (src/lib/workers), a builder-core work engine that picks the
 * tenant from the token. The platform worker serves every owner's M4 tenant (D89).
 *
 * An app's M2M client asks with `grant_type=client_credentials` and
 * `resource=<the worker's audience>` (RFC 8707), for one of its users
 * (`external_user_id`) or, without one, for the app owner. The tenant is the app
 * owner's for the app's Stripe plane, derived here and never taken from the request,
 * and so is the worker: a resource naming any other worker is refused.
 * The actor's allocation is allotted through the worker on every request (a repeat
 * replays it), so a token always names an actor whose allocation key the worker holds:
 * never a payment route's actor, which an app's backend can register.
 *
 * Every check comes before anything is made, allotted or signed:
 * - the owner's token (no `external_user_id`) needs `sign:job` on the M2M client and
 *   the app's public client, as the owner's signer mint does;
 * - a user's token needs `sign:mint_user_token` and an active user of this app
 *   (`app_users`); an empty or unknown id is refused, never taken as the owner. The
 *   owner's own id is a user like any other: whoever signed in to the app is the payer,
 *   so their token spends the allocation their checkout funds (`eu_…`), not the
 *   owner's wallet;
 * - the app's Stripe plane must be set (`app_billing_config`), never assumed live.
 *
 * Claims: `sub` the actor (`owner-{users.id}` or `eu_{end_users.id}`), `tenant_id`,
 * `client_id` (the public `app_…` id), `external_user_id`, `billing_subject_key`, and
 * the work scopes; `typ: at+jwt`, a `jti`, and at most an hour of life. The worker's
 * settings: LPB_JWT_ISSUER (this issuer), LPB_JWT_AUDIENCE (its audience),
 * LPB_JWT_TENANT_CLAIM=tenant_id, and LPB_JWT_ATTRIBUTE_CLAIMS
 * `client_id=client_id,external_user_id=external_user_id,billing_subject=billing_subject_key`.
 */
import { and, eq } from "drizzle-orm";
import { SignJWT } from "jose";
import { v4 as uuidv4 } from "uuid";

import { db } from "@/db/index";
import { appBillingConfig, appUsers } from "@/db/schema";
import {
  loadAppBalanceBinding,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import { allotEndUser } from "@/lib/clearinghouse/end-user-allocations";
import { ensureOwnerAllocation, OwnerTenantError } from "@/lib/clearinghouse/owner-tenants";
import { adoptAllottedRoute, PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { validateClientSecret } from "@/lib/oidc/clients";
import { getIssuer } from "@/lib/oidc/issuer-urls";
import { ACCESS_TOKEN_JWT_TYP, ensureSigningKey } from "@/lib/oidc/jwks";
import {
  assertM2mCanMintOwnerSignJob,
  loadM2mAllowedScopes,
  MintUserSignerTokenError,
  resolveLinkedM2mApp,
} from "@/lib/oidc/mint-user-signer-token";
import { SIGN_MINT_USER_TOKEN_SCOPE } from "@/lib/oidc/scopes";
import { resolveOpenMeterBillingIdentity } from "@/lib/openmeter/billing-identity";
import { isWorkerAudience, resolveWorker } from "@/lib/workers/resolve-worker";
import type { WorkerResolver } from "@/lib/workers/types";

/** Everything builder-core lets a token's scopes grant (its GRANTABLE operations). */
export const ROUTER_TOKEN_SCOPES = ["discover", "jobs.run", "jobs.read", "costs.read", "events.read"] as const;

const DEFAULT_TTL_SECONDS = 900;
const MAX_TTL_SECONDS = 3600; // builder-core refuses a longer token (LPB_JWT_MAX_LIFETIME_S)

export class RouterTokenError extends Error {
  constructor(
    readonly code: "invalid_client" | "invalid_request" | "invalid_scope" | "invalid_target" | "temporarily_unavailable",
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function routerTokenTtlSeconds(): number {
  const raw = Number(process.env.ROUTER_TOKEN_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TTL_SECONDS;
  return Math.min(Math.max(Math.floor(raw), 60), MAX_TTL_SECONDS);
}

/** A client_credentials request whose resource is a worker. */
export function isRouterTokenRequest(params: URLSearchParams): boolean {
  return params.get("grant_type") === "client_credentials" && params.getAll("resource").some(isWorkerAudience);
}

type Actor = { tenantId: string; actorId: string };

export type RouterTokenDeps = {
  authenticate: (clientId: string, clientSecret: string) => Promise<boolean>;
  linkedApp: typeof resolveLinkedM2mApp;
  m2mScopes: (clientId: string) => Promise<Set<string>>;
  /** Refuses (MintUserSignerTokenError) an M2M client that may not run paid work as the app owner. */
  assertOwnerSignJob: (clientId: string) => Promise<unknown>;
  /** Whether the id names an active user of the app. */
  isAppUser: (appId: string, externalUserId: string) => Promise<boolean>;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  /** The app's Stripe plane from its billing config (true: live), or null when it has none. */
  livemode: (appId: string) => Promise<boolean | null>;
  /** The worker that runs the owner's jobs on the plane. */
  worker: WorkerResolver;
  /** The payer's billing identity, on the plane the token's tenant was chosen for. */
  billingIdentity: (input: {
    clientId: string;
    externalUserId: string;
    stripeLivemode: boolean;
  }) => Promise<{ payerCustomerKey: string }>;
  ownerActor: (ownerId: string, livemode: boolean) => Promise<Actor>;
  endUserActor: (input: {
    appId: string;
    ownerId: string;
    externalUserId: string;
    livemode: boolean;
  }) => Promise<Actor & { allocationId: string }>;
  /** Make the allocation the user's payment route unless they have a current one. */
  adoptRoute: (
    appId: string,
    externalUserId: string,
    livemode: boolean,
    allocation: Actor & { allocationId: string },
  ) => Promise<unknown>;
  sign: (claims: RouterTokenClaims, audience: string) => Promise<string>;
  now: () => Date;
};

export type RouterTokenClaims = {
  sub: string;
  tenant_id: string;
  client_id: string;
  external_user_id: string;
  billing_subject_key: string;
  scope: string;
  iat: number;
  exp: number;
};

export const defaultRouterTokenDeps: RouterTokenDeps = {
  authenticate: validateClientSecret,
  linkedApp: resolveLinkedM2mApp,
  m2mScopes: loadM2mAllowedScopes,
  assertOwnerSignJob: assertM2mCanMintOwnerSignJob,
  isAppUser: async (appId, externalUserId) => {
    const [row] = await db
      .select({ status: appUsers.status })
      .from(appUsers)
      .where(and(eq(appUsers.clientId, appId), eq(appUsers.externalUserId, externalUserId)))
      .limit(1);
    return row?.status === "active";
  },
  loadBinding: loadAppBalanceBinding,
  livemode: async (appId) => {
    const [row] = await db
      .select({ livemode: appBillingConfig.stripeLivemode })
      .from(appBillingConfig)
      .where(eq(appBillingConfig.clientId, appId))
      .limit(1);
    return row ? row.livemode : null;
  },
  billingIdentity: resolveOpenMeterBillingIdentity,
  worker: resolveWorker,
  ownerActor: ensureOwnerAllocation,
  // The actor is always eu_{end_users.id}, allotted (or replayed) through the worker, so the
  // worker holds its key. Never a payment route's actor: the app's backend can write routes.
  endUserActor: allotEndUser,
  adoptRoute: adoptAllottedRoute,
  sign: signRouterToken,
  now: () => new Date(),
};

export async function signRouterToken(claims: RouterTokenClaims, audience: string): Promise<string> {
  const key = await ensureSigningKey();
  const { sub, iat, exp, ...rest } = claims;
  return new SignJWT(rest)
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: ACCESS_TOKEN_JWT_TYP })
    .setIssuer(getIssuer())
    .setAudience(audience)
    .setSubject(sub)
    .setJti(uuidv4())
    .setIssuedAt(iat)
    .setNotBefore(iat)
    .setExpirationTime(exp)
    .sign(key.privateKey);
}

async function actorFor(
  binding: AppBalanceBinding,
  externalUserId: string | null,
  livemode: boolean,
  deps: RouterTokenDeps,
): Promise<Actor> {
  try {
    if (externalUserId === null) return await deps.ownerActor(binding.ownerId, livemode);
    const allocation = await deps.endUserActor({ appId: binding.appId, ownerId: binding.ownerId, externalUserId, livemode });
    await adoptRouteOrWarn(binding.appId, externalUserId, livemode, allocation, deps);
    return allocation;
  } catch (err) {
    if (err instanceof OwnerTenantError) throw new RouterTokenError("temporarily_unavailable", err.message, 503);
    throw err;
  }
}

/** The route is for payments: a token does not wait on it, and checkout registers it later. */
async function adoptRouteOrWarn(
  appId: string,
  externalUserId: string,
  livemode: boolean,
  allocation: Actor & { allocationId: string },
  deps: RouterTokenDeps,
): Promise<void> {
  try {
    await deps.adoptRoute(appId, externalUserId, livemode, allocation);
  } catch (err) {
    if (!(err instanceof PaymentRouteError)) throw err;
    console.warn(`[router-token] payment route not registered for ${sanitizeForLog(appId)}: ${sanitizeForLog(err.message)}`);
  }
}

/**
 * Who the token is for, once the client may ask for them: null for the owner (no
 * `external_user_id`), else an active user of the app, the owner signed in included.
 */
async function authorizedSubject(
  input: { clientId: string; externalUserId: string | null },
  app: { developerAppId: string; ownerId: string },
  deps: RouterTokenDeps,
): Promise<string | null> {
  const named = input.externalUserId === null ? null : input.externalUserId.trim();
  if (named === "") throw new RouterTokenError("invalid_request", "external_user_id is empty", 400);
  if (named === null) {
    try {
      await deps.assertOwnerSignJob(input.clientId);
    } catch (err) {
      if (!(err instanceof MintUserSignerTokenError)) throw err;
      throw new RouterTokenError("invalid_scope", "The owner's token needs sign:job on the M2M and public clients", 400);
    }
    return null;
  }
  if (!(await deps.m2mScopes(input.clientId)).has(SIGN_MINT_USER_TOKEN_SCOPE)) {
    throw new RouterTokenError("invalid_scope", `M2M client lacks ${SIGN_MINT_USER_TOKEN_SCOPE}`, 400);
  }
  if (!(await deps.isAppUser(app.developerAppId, named))) {
    throw new RouterTokenError("invalid_request", "external_user_id is not an active user of this app", 400);
  }
  return named;
}

/** The token response for a router token request (see the module comment). */
export async function handleRouterTokenRequest(
  input: { clientId: string; clientSecret: string; externalUserId: string | null; resource: string[] },
  deps: RouterTokenDeps = defaultRouterTokenDeps,
): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
  if (!input.clientId || !(await deps.authenticate(input.clientId, input.clientSecret))) {
    throw new RouterTokenError("invalid_client", "Invalid client credentials", 401);
  }
  const app = await deps.linkedApp(input.clientId);
  if (!app) throw new RouterTokenError("invalid_client", "Router tokens are for an app's M2M client", 401);
  const binding = await deps.loadBinding(app.developerAppId);
  if (binding?.authority !== "m4") {
    throw new RouterTokenError("invalid_target", "The app's balance is not on the M4 clearinghouse", 400);
  }
  const externalUserId = await authorizedSubject(input, app, deps);
  const livemode = await deps.livemode(app.developerAppId);
  if (livemode === null) {
    throw new RouterTokenError(
      "invalid_request",
      "The app has no billing configuration: set its Stripe plane before its first router token",
      400,
    );
  }
  const worker = await deps.worker(binding.ownerId, livemode);
  if (!worker) {
    throw new RouterTokenError("temporarily_unavailable", "No worker runs this app's jobs yet", 503);
  }
  if (!input.resource.includes(worker.audience)) {
    throw new RouterTokenError("invalid_target", `This app's jobs run on the worker ${worker.audience}`, 400);
  }
  const actor = await actorFor(binding, externalUserId, livemode, deps);
  const subject = externalUserId ?? app.ownerId;
  const ttl = routerTokenTtlSeconds();
  const iat = Math.floor(deps.now().getTime() / 1000);
  const scope = ROUTER_TOKEN_SCOPES.join(" ");
  const claims: RouterTokenClaims = {
    sub: actor.actorId,
    tenant_id: actor.tenantId,
    client_id: app.publicClientId,
    external_user_id: subject,
    billing_subject_key: (
      await deps.billingIdentity({ clientId: app.publicClientId, externalUserId: subject, stripeLivemode: livemode })
    ).payerCustomerKey,
    scope,
    iat,
    exp: iat + ttl,
  };
  const accessToken = await deps.sign(claims, worker.audience);
  return { access_token: accessToken, token_type: "Bearer", expires_in: ttl, scope };
}
