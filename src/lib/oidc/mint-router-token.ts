/**
 * Router tokens (docs/adr-app-tenants.md): access tokens for the worker that
 * runs a payer's jobs (src/lib/workers), a builder-core work engine that picks the
 * tenant from the token. The platform worker serves every app's M4 tenant (D89).
 *
 * Two requests get one, each with `resource=<the worker's audience>` (RFC 8707):
 * - an app's M2M client with `grant_type=client_credentials`, for one of its users
 *   (`external_user_id`) or, without one, for the app owner;
 * - an RFC 8693 exchange of an app user's API key (`subject_token_type=…:api_key`),
 *   for that user. The key is the credential, as in the API-key signer exchange:
 *   a worker exchanges the key an editor sends it (OpenAI-compatible clients hold
 *   one static key), and so can the user's own code. Client credentials are optional;
 *   when given they must be valid.
 * Both share one mint (`mintRouterToken`), so they make the same checks.
 *
 * The payer is always an active user of one app, paying from their allocation in that
 * app's tenant. A user of a developer's app pays in that app. The app owner pays from
 * their builder account (src/lib/clearinghouse/builder-account.ts): their allocation as a
 * user of the platform default app, the same one whichever of their apps asks, so an owner
 * has one balance. Everything about the token is the payer's, derived here and never taken
 * from the request: the payer's app must be on M4, its Stripe plane picks the tenant, its
 * owner's worker serves that tenant (a resource naming any other worker is refused), and
 * the claims name the payer. The requesting app only authorizes.
 * The actor's allocation is allotted through the worker on every request (a repeat
 * replays it), so a token always names an actor whose allocation key the worker holds:
 * never a payment route's actor, which an app's backend can register.
 *
 * Every check comes before anything is made, allotted or signed:
 * - a key must be an active app user's (`resolveActiveAppApiKeyFromBearer`), else
 *   `invalid_grant`;
 * - the owner's token (no `external_user_id`) needs `sign:job` on the M2M client and
 *   the app's public client, as the owner's signer mint does, and the owner must be an
 *   active user of the platform default app;
 * - a user's token needs `sign:mint_user_token` and an active user of this app
 *   (`app_users`); an empty or unknown id is refused, never taken as the owner. An id a
 *   developer's app gave its user is that app's, even when it equals the owner's;
 * - the payer's app must have a Stripe plane (`app_billing_config`), never assumed live.
 *
 * Claims: `sub` the actor (`eu_{end_users.id}`), `tenant_id`, `client_id` (the payer's
 * app, its public `app_…` id), `external_user_id`, `billing_subject_key`, and the work
 * scopes; `typ: at+jwt`, a `jti`, and at most an hour of life. The worker's
 * settings: LPB_JWT_ISSUER (this issuer), LPB_JWT_AUDIENCE (its audience),
 * LPB_JWT_TENANT_CLAIM=tenant_id, and LPB_JWT_ATTRIBUTE_CLAIMS
 * `client_id=client_id,external_user_id=external_user_id,billing_subject=billing_subject_key`.
 */
import { and, eq } from "drizzle-orm";
import { SignJWT } from "jose";
import { v4 as uuidv4 } from "uuid";

import { db } from "@/db/index";
import { appUsers } from "@/db/schema";
import { resolveActiveAppApiKeyFromBearer } from "@/lib/app-api-keys";
import {
  loadAppBalanceBinding,
  loadAppLivemode,
  type AppBalanceBinding,
} from "@/lib/clearinghouse/authority";
import { allotEndUser, EndUserAlreadyAllotted } from "@/lib/clearinghouse/end-user-allocations";
import { AppTenantError } from "@/lib/clearinghouse/app-tenants";
import { builderAccountApp, ensureBuilderAccount, type BuilderAccountApp } from "@/lib/clearinghouse/builder-account";
import { adoptAllottedRoute, PaymentRouteError } from "@/lib/clearinghouse/payment-routes";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import {
  GRANT_TYPE_TOKEN_EXCHANGE,
  isApiKeySubjectTokenType,
} from "@/lib/oidc/app-scoped-signer-token-exchange";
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
    readonly code:
      | "invalid_client"
      | "invalid_grant"
      | "invalid_request"
      | "invalid_scope"
      | "invalid_target"
      | "temporarily_unavailable",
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

const ISSUED_ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** A request for a router token, by the M2M client or by an app user's API key. */
export type RouterTokenRequest =
  | {
      grant: "client_credentials";
      clientId: string;
      clientSecret: string;
      externalUserId: string | null;
      resource: string[];
    }
  | { grant: "api_key"; subjectToken: string; clientId: string; clientSecret: string; resource: string[] };

export type RouterTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  /** RFC 8693: present on an exchange's answer. */
  issued_token_type?: typeof ISSUED_ACCESS_TOKEN_TYPE;
};

/**
 * The router token request a token form asks for, or null when it asks for something
 * else: client_credentials or an API-key exchange, with a worker as its resource.
 */
export function routerTokenRequest(
  params: URLSearchParams,
  client: { clientId: string; clientSecret: string },
): RouterTokenRequest | null {
  const resource = params.getAll("resource");
  if (!resource.some(isWorkerAudience)) return null;
  const grantType = params.get("grant_type");
  if (grantType === "client_credentials") {
    return { grant: "client_credentials", ...client, externalUserId: params.get("external_user_id"), resource };
  }
  if (grantType === GRANT_TYPE_TOKEN_EXCHANGE && isApiKeySubjectTokenType(params.get("subject_token_type") ?? "")) {
    return { grant: "api_key", subjectToken: params.get("subject_token") ?? "", ...client, resource };
  }
  return null;
}

type Actor = { tenantId: string; actorId: string };

export type RouterTokenDeps = {
  authenticate: (clientId: string, clientSecret: string) => Promise<boolean>;
  /** The app user an active API key belongs to, or null for any other credential. */
  apiKey: (subjectToken: string) => Promise<{ developerAppId: string; publicClientId: string; externalUserId: string } | null>;
  linkedApp: typeof resolveLinkedM2mApp;
  m2mScopes: (clientId: string) => Promise<Set<string>>;
  /** Refuses (MintUserSignerTokenError) an M2M client that may not run paid work as the app owner. */
  assertOwnerSignJob: (clientId: string) => Promise<unknown>;
  /** Whether the id names an active user of the app. */
  isAppUser: (appId: string, externalUserId: string) => Promise<boolean>;
  /** The app whose users are builders: an owner's own usage is paid there. */
  builderAccountApp: () => Promise<BuilderAccountApp | null>;
  /** Make the owner's builder account unless they have one; whether it is active. */
  builderAccount: (app: BuilderAccountApp, userId: string) => Promise<boolean>;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  /** The app's Stripe plane from its billing config (true: live), or null when it has none. */
  livemode: (appId: string) => Promise<boolean | null>;
  /** The worker that serves an owner's tenants on the plane. */
  worker: WorkerResolver;
  /** The payer's billing identity, on the plane the token's tenant was chosen for. */
  billingIdentity: (input: {
    clientId: string;
    externalUserId: string;
    stripeLivemode: boolean;
  }) => Promise<{ payerCustomerKey: string }>;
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
  /** Told who pays for a token once it is signed, for work after the response (a builder's starter credit). */
  onPaidBy: (payer: { developerAppId: string; externalUserId: string }) => void;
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
  apiKey: resolveActiveAppApiKeyFromBearer,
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
  builderAccountApp,
  builderAccount: ensureBuilderAccount,
  loadBinding: loadAppBalanceBinding,
  livemode: loadAppLivemode,
  billingIdentity: resolveOpenMeterBillingIdentity,
  worker: resolveWorker,
  // The actor is always eu_{end_users.id}, allotted (or replayed) through the worker, so the
  // worker holds its key. Never a payment route's actor: the app's backend can write routes.
  endUserActor: allotEndUser,
  adoptRoute: adoptAllottedRoute,
  sign: signRouterToken,
  onPaidBy: () => undefined,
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

/** The payer's allocation, allotted (or replayed) through the worker, and made their payment route. */
async function payerActor(payer: Payer, livemode: boolean, deps: RouterTokenDeps): Promise<Actor> {
  const { binding, externalUserId } = payer;
  try {
    const allocation = await deps.endUserActor({ appId: binding.appId, ownerId: binding.ownerId, externalUserId, livemode });
    await adoptRouteOrWarn(binding.appId, externalUserId, livemode, allocation, deps);
    return allocation;
  } catch (err) {
    if (err instanceof AppTenantError) throw new RouterTokenError("temporarily_unavailable", err.message, 503);
    // Final, not "try again": the router answers 403 with this reason.
    if (err instanceof EndUserAlreadyAllotted) throw new RouterTokenError("invalid_request", err.message, 400);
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

/** Who pays for a token's work: an active user of one app, from their allocation in its tenant. */
type Payer = {
  app: { developerAppId: string; publicClientId: string };
  binding: AppBalanceBinding;
  externalUserId: string;
};

/** The app's binding, which must be on the M4 clearinghouse. */
async function m4Binding(appId: string, deps: RouterTokenDeps, refusal: string): Promise<AppBalanceBinding> {
  const binding = await deps.loadBinding(appId);
  if (binding?.authority !== "m4") throw new RouterTokenError("invalid_target", refusal, 400);
  return binding;
}

/** A user of the app, paying in it. */
async function appUserPayer(
  app: { developerAppId: string; publicClientId: string },
  externalUserId: string,
  deps: RouterTokenDeps,
): Promise<Payer> {
  const binding = await m4Binding(app.developerAppId, deps, "The app's balance is not on the M4 clearinghouse");
  return { app, binding, externalUserId };
}

/** The owner, paying from their builder account, whichever of their apps asks. */
async function ownerPayer(ownerId: string, deps: RouterTokenDeps): Promise<Payer> {
  const app = await deps.builderAccountApp();
  if (!app) throw new RouterTokenError("temporarily_unavailable", "There is no platform default app for builders' accounts", 503);
  const binding = await m4Binding(app.developerAppId, deps, "The owner's builder account is not on the M4 clearinghouse");
  if (!(await deps.builderAccount(app, ownerId))) {
    throw new RouterTokenError("invalid_request", "The owner's builder account is suspended", 400);
  }
  return { app, binding, externalUserId: ownerId };
}

/**
 * Who the M2M client's token is for, once it may ask for them: the owner (no
 * `external_user_id`), or an active user of its app.
 */
async function m2mPayer(
  input: { clientId: string; externalUserId: string | null },
  app: { developerAppId: string; ownerId: string; publicClientId: string },
  deps: RouterTokenDeps,
): Promise<Payer> {
  const named = input.externalUserId === null ? null : input.externalUserId.trim();
  if (named === "") throw new RouterTokenError("invalid_request", "external_user_id is empty", 400);
  if (named === null) {
    try {
      await deps.assertOwnerSignJob(input.clientId);
    } catch (err) {
      if (!(err instanceof MintUserSignerTokenError)) throw err;
      throw new RouterTokenError("invalid_scope", "The owner's token needs sign:job on the M2M and public clients", 400);
    }
    return ownerPayer(app.ownerId, deps);
  }
  if (!(await deps.m2mScopes(input.clientId)).has(SIGN_MINT_USER_TOKEN_SCOPE)) {
    throw new RouterTokenError("invalid_scope", `M2M client lacks ${SIGN_MINT_USER_TOKEN_SCOPE}`, 400);
  }
  const payer = await appUserPayer(app, named, deps);
  if (!(await deps.isAppUser(app.developerAppId, named))) {
    throw new RouterTokenError("invalid_request", "external_user_id is not an active user of this app", 400);
  }
  return payer;
}

/** The M2M client's payer: the owner, or an active user of its app it may mint for. */
async function m2mSubject(
  input: Extract<RouterTokenRequest, { grant: "client_credentials" }>,
  deps: RouterTokenDeps,
): Promise<Payer> {
  if (!input.clientId || !(await deps.authenticate(input.clientId, input.clientSecret))) {
    throw new RouterTokenError("invalid_client", "Invalid client credentials", 401);
  }
  const app = await deps.linkedApp(input.clientId);
  if (!app) throw new RouterTokenError("invalid_client", "Router tokens are for an app's M2M client", 401);
  return m2mPayer(input, app, deps);
}

/** The API key's payer: the active app user it belongs to, in that app. */
async function apiKeySubject(
  input: Extract<RouterTokenRequest, { grant: "api_key" }>,
  deps: RouterTokenDeps,
): Promise<Payer> {
  if (input.clientId && !(await deps.authenticate(input.clientId, input.clientSecret))) {
    throw new RouterTokenError("invalid_client", "Invalid client credentials", 401);
  }
  const key = input.subjectToken.trim() ? await deps.apiKey(input.subjectToken) : null;
  if (!key) throw new RouterTokenError("invalid_grant", "subject_token is not an active API key of an app user", 400);
  return appUserPayer(key, key.externalUserId, deps);
}

/** Sign the payer's token for the worker that serves their tenant (see the module comment). */
async function mintRouterToken(payer: Payer, resource: string[], deps: RouterTokenDeps): Promise<RouterTokenResponse> {
  const livemode = await deps.livemode(payer.app.developerAppId);
  if (livemode === null) {
    throw new RouterTokenError(
      "invalid_request",
      "The app has no billing configuration: set its Stripe plane before its first router token",
      400,
    );
  }
  const worker = await deps.worker(payer.binding.ownerId, livemode);
  if (!worker) {
    throw new RouterTokenError("temporarily_unavailable", "No worker runs this app's jobs yet", 503);
  }
  if (!resource.includes(worker.audience)) {
    throw new RouterTokenError("invalid_target", `This app's jobs run on the worker ${worker.audience}`, 400);
  }
  const actor = await payerActor(payer, livemode, deps);
  const ttl = routerTokenTtlSeconds();
  const iat = Math.floor(deps.now().getTime() / 1000);
  const scope = ROUTER_TOKEN_SCOPES.join(" ");
  const { publicClientId } = payer.app;
  const claims: RouterTokenClaims = {
    sub: actor.actorId,
    tenant_id: actor.tenantId,
    client_id: publicClientId,
    external_user_id: payer.externalUserId,
    billing_subject_key: (
      await deps.billingIdentity({ clientId: publicClientId, externalUserId: payer.externalUserId, stripeLivemode: livemode })
    ).payerCustomerKey,
    scope,
    iat,
    exp: iat + ttl,
  };
  const accessToken = await deps.sign(claims, worker.audience);
  try {
    deps.onPaidBy({ developerAppId: payer.app.developerAppId, externalUserId: payer.externalUserId });
  } catch (err) {
    // Work after the response never costs the caller their token.
    console.error("[router-token] after-mint work not scheduled:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
  }
  return { access_token: accessToken, token_type: "Bearer", expires_in: ttl, scope };
}

/** The token response for a router token request (see the module comment). */
export async function handleRouterTokenRequest(
  input: RouterTokenRequest,
  deps: RouterTokenDeps = defaultRouterTokenDeps,
): Promise<RouterTokenResponse> {
  if (input.grant === "client_credentials") {
    return mintRouterToken(await m2mSubject(input, deps), input.resource, deps);
  }
  const minted = await mintRouterToken(await apiKeySubject(input, deps), input.resource, deps);
  return { ...minted, issued_token_type: ISSUED_ACCESS_TOKEN_TYPE };
}
