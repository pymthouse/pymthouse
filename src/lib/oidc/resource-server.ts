/**
 * The one OAuth 2.0 resource-server verifier for the Builder, billing and
 * end-user API surfaces (docs/adr-resource-server.md).
 *
 * Every bearer credential presented to those surfaces — `pmth_*` session
 * tokens, JWT access tokens, opaque node-oidc-provider access tokens — is
 * verified here and nowhere else. Route guards and auth helpers delegate to
 * this module; no route imports `jose` or verifies a token itself (enforced
 * by src/test/resource-server-structure.test.ts).
 *
 * JWT rules mirror the builder-core resource server this platform
 * interoperates with (`livepeer_builder/adapters/jwt.py`): RFC 9068
 * `typ: at+jwt` only (an ID token is not an API credential), RS256 against
 * the local JWKS, `iss` and `aud` checks, required `exp`/`iat`/`jti`, a
 * lifetime cap, and a sender-constrained (`cnf`) token is refused rather
 * than accepted unverified.
 *
 * Outcomes are distinct so routes can answer correctly: a bad credential is
 * `invalid` (401 + `WWW-Authenticate`), an unreachable key source or token
 * store is `unavailable` (503 — never 401), matching builder-core's
 * `IdentityUnavailable` rule.
 */

import * as jose from "jose";

import { getBuilderApiResource, getCanonicalIssuer } from "@/lib/oidc/issuer-urls";
import { getPublicJWKS } from "@/lib/oidc/jwks";
import { validateBearerToken } from "@/lib/auth";

/** RFC 9068 access token `typ`. An ID token (`JWT`) is not an API credential. */
const ACCESS_TOKEN_TYPES = new Set(["at+jwt", "application/at+jwt"]);
/** Only asymmetric RS256 over the local JWKS; never a shared secret. */
const ALLOWED_ALGORITHMS = ["RS256"] as const;
const DEFAULT_MAX_LIFETIME_SECONDS = 3600;

export type ResourceServerOutcome =
  | { status: "valid"; auth: ResourceServerAuth; payload?: jose.JWTPayload }
  | { status: "invalid"; reason: string }
  | { status: "unavailable"; reason: string };

export type ResourceServerAuth = {
  /** `sub` for JWT/OIDC credentials; the account id for opaque tokens; null for `pmth_` sessions. */
  userId: string | null;
  endUserId: string | null;
  /** Public `app_…` client id (`client_id`/`azp` claim, or the OIDC client). */
  appId: string | null;
  /** `jti` for JWT/OIDC credentials; the session id for `pmth_` keys. */
  sessionId: string;
  /** Space list normalized to commas, as `hasScope` expects. */
  scopes: string;
  tokenHash: string;
  /** `session` = `pmth_` row; `oidc` = issuer JWT or opaque access token. */
  source: "session" | "oidc";
};

/** The RFC 6750 challenge every 401 on these surfaces carries. */
export const BEARER_CHALLENGE = 'Bearer realm="pymthouse"';

function maxLifetimeSeconds(): number {
  const raw = Number(process.env.RESOURCE_SERVER_MAX_TOKEN_LIFETIME_S);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_LIFETIME_SECONDS;
  return raw;
}

/**
 * The audience(s) a JWT presented to these surfaces must name: the canonical
 * issuer during the migration window, and the Builder/payments resource
 * identifier (`BUILDER_API_RESOURCE`, phase 2) once a token is minted for it.
 */
export function allowedAudiences(): string[] {
  const audiences = [getCanonicalIssuer()];
  const resource = getBuilderApiResource();
  if (!audiences.includes(resource)) {
    audiences.push(resource);
  }
  return audiences;
}

/**
 * Whether an issuer-audience token is still accepted on these surfaces.
 * On during the migration window (phase 1 and the default of phase 2); the
 * operator flips `RESOURCE_SERVER_ALLOW_ISSUER_AUD=0` at the agreed cutoff.
 */
export function issuerAudienceAllowed(): boolean {
  const flag = process.env.RESOURCE_SERVER_ALLOW_ISSUER_AUD?.trim();
  if (!flag) return true;
  return !["0", "false", "off", "no"].includes(flag.toLowerCase());
}

function oidcScopesFromSpaceList(raw: string): string {
  return raw.trim().replaceAll(/\s+/g, ",");
}

function readStringClaim(payload: jose.JWTPayload, name: string): string | null {
  const value = (payload as Record<string, unknown>)[name];
  return typeof value === "string" && value ? value : null;
}

function readScopes(payload: jose.JWTPayload): string {
  const scope = readStringClaim(payload, "scope") ?? "";
  const scp = payload.scp;
  let fromScp = "";
  if (Array.isArray(scp)) {
    fromScp = scp.filter((value): value is string => typeof value === "string").join(" ");
  } else if (typeof scp === "string") {
    fromScp = scp;
  }
  return oidcScopesFromSpaceList(scope || fromScp);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function describeJwtError(error: unknown): string {
  if (error instanceof jose.errors.JWKSInvalid) return "the signing keys cannot be read";
  if (error instanceof jose.errors.JWKSNoMatchingKey) return "the token's signing key is unknown";
  if (error instanceof jose.errors.JWTExpired) return "the token has expired";
  if (error instanceof jose.errors.JWTClaimValidationFailed) {
    return `the token has an invalid claim: ${error.message}`;
  }
  if (error instanceof jose.errors.JWSSignatureVerificationFailed) {
    return "the token's signature does not verify";
  }
  if (error instanceof jose.errors.JWTInvalid) return `invalid token: ${error.message}`;
  return "invalid token";
}

/**
 * The header gates before any key is read: a readable header, an allowed
 * algorithm, and the RFC 9068 `at+jwt` type (an ID token is not an API
 * credential). Returns the refusal, or null when the header passes.
 */
function headerRefusal(token: string): { status: "invalid"; reason: string } | null {
  let header: jose.ProtectedHeaderParameters;
  try {
    header = jose.decodeProtectedHeader(token);
  } catch {
    return { status: "invalid", reason: "the token's header is not readable" };
  }
  // The header is untrusted JSON: `alg` and `typ` may be any type, not only a string.
  const alg: unknown = header.alg;
  if (
    typeof alg !== "string" ||
    !ALLOWED_ALGORITHMS.includes(alg as (typeof ALLOWED_ALGORITHMS)[number])
  ) {
    return {
      status: "invalid",
      reason: `the token's algorithm ${typeof alg === "string" ? alg : "(none)"} is not allowed`,
    };
  }
  const typ: unknown = header.typ;
  if (typeof typ !== "string" || !ACCESS_TOKEN_TYPES.has(typ.toLowerCase())) {
    return {
      status: "invalid",
      reason: `the token type ${typeof typ === "string" ? typ : "(none)"} is not an access token (at+jwt)`,
    };
  }
  return null;
}

/**
 * The claim gates jose does not cover: a sender-constrained token is refused
 * (RFC 8705 / 9449, fail closed like builder-core), `exp`/`iat` must be
 * finite numbers, `iat` must not be in the future (jose checks no `iat`
 * unless given a maximum age, so a token issued "next year" would otherwise
 * pass the lifetime cap and stay usable until then), `exp` must follow `iat`,
 * and the lifetime must stay under the cap.
 */
const CLOCK_TOLERANCE_SECONDS = 30;

function claimsRefusal(payload: jose.JWTPayload): { status: "invalid"; reason: string } | null {
  const claims = payload as Record<string, unknown>;
  if ("cnf" in claims) {
    return { status: "invalid", reason: "the token is sender-constrained (cnf)" };
  }
  const exp = payload.exp;
  const iat = payload.iat;
  if (
    typeof exp !== "number" ||
    typeof iat !== "number" ||
    !Number.isFinite(exp) ||
    !Number.isFinite(iat)
  ) {
    return { status: "invalid", reason: "the token's exp and iat must be numbers" };
  }
  if (iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS) {
    return { status: "invalid", reason: "the token was issued in the future" };
  }
  if (exp <= iat) {
    return { status: "invalid", reason: "the token expires before it was issued" };
  }
  const max = maxLifetimeSeconds();
  if (exp - iat > max) {
    return {
      status: "invalid",
      reason: `the token's lifetime of ${exp - iat}s is longer than ${max}s`,
    };
  }
  return null;
}

/**
 * Verify a JWT access token presented as an API credential. Never returns
 * null for a bad token: verification failures are `{ status: "invalid" }`,
 * and only a failure to read the key source is `{ status: "unavailable" }`
 * (the loader rejecting, whatever the error, or returning an unusable set).
 *
 * `jwksLoader` exists so tests can inject a key set without a database;
 * production always uses the DB-backed {@link getPublicJWKS}.
 */
export async function verifyResourceServerJwt(
  token: string,
  jwksLoader: () => Promise<jose.JSONWebKeySet> = getPublicJWKS,
): Promise<ResourceServerOutcome> {
  const headerProblem = headerRefusal(token);
  if (headerProblem) return headerProblem;

  // The key source is read on its own: any failure there (a database error,
  // a timeout) says nothing about the credential, so it is `unavailable`.
  let keySet: ReturnType<typeof jose.createLocalJWKSet>;
  try {
    keySet = jose.createLocalJWKSet(await jwksLoader());
  } catch (error) {
    return {
      status: "unavailable",
      reason: `the signing keys cannot be read: ${errorMessage(error)}`,
    };
  }

  let payload: jose.JWTPayload;
  try {
    const issuer = getCanonicalIssuer();
    ({ payload } = await jose.jwtVerify(token, keySet, {
      issuer,
      // jose checks the token's aud against every entry; phase 2's resource
      // audience joins the issuer during the migration window.
      audience: allowedAudiences(),
      algorithms: [...ALLOWED_ALGORITHMS],
      typ: "at+jwt",
      requiredClaims: ["exp", "iat", "iss", "aud", "jti"],
    }));
  } catch (error) {
    if (error instanceof jose.errors.JWKSInvalid) {
      return { status: "unavailable", reason: "the signing keys cannot be read" };
    }
    return { status: "invalid", reason: describeJwtError(error) };
  }

  const claimProblem = claimsRefusal(payload);
  if (claimProblem) return claimProblem;

  const refusal = audienceAfterWindowRefusal(payload.aud);
  if (refusal) return refusal;

  return {
    status: "valid",
    payload,
    auth: {
      userId: readStringClaim(payload, "sub"),
      endUserId: null,
      appId: readStringClaim(payload, "client_id") ?? readStringClaim(payload, "azp"),
      sessionId: readStringClaim(payload, "jti") ?? `jwt_${Date.now()}`,
      scopes: readScopes(payload),
      tokenHash: "",
      source: "oidc",
    },
  };
}

/**
 * The one audience policy for every token kind. During the migration window
 * there is nothing more to check (a JWT's `aud` was already matched against
 * {@link allowedAudiences}). After it, a token must name the Builder/payments
 * resource. When that identifier is still the issuer (the default), every
 * issuer-audience token names it and passes; a distinct identifier refuses
 * the rest, including a token that names no audience at all.
 */
function audienceAfterWindowRefusal(
  aud: unknown,
): { status: "invalid"; reason: string } | null {
  if (issuerAudienceAllowed()) return null;
  const resource = getBuilderApiResource();
  const issuer = getCanonicalIssuer();
  if (resource === issuer) return null;
  const names = Array.isArray(aud) ? aud : [aud];
  if (names.includes(resource)) return null;
  return {
    status: "invalid",
    reason: "the token's audience is not the Builder/payments API resource",
  };
}

/** The fields of a stored opaque access token this module reads. */
export type StoredAccessToken = {
  accountId?: unknown;
  clientId?: unknown;
  scope?: unknown;
  jti?: unknown;
  aud?: unknown;
  isSenderConstrained?: () => boolean;
};

async function findProviderAccessToken(token: string): Promise<StoredAccessToken | undefined> {
  const { getProvider } = await import("@/lib/oidc/provider");
  const provider = await getProvider();
  return provider.AccessToken.find(token);
}

/**
 * Opaque node-oidc-provider access tokens (the jti-shaped bearer, stored in
 * `oidc_payloads`). Folded in from the old `authenticateOpaqueOidcAccessToken`.
 * The same audience policy as JWTs applies to the stored token's `aud`, and a
 * sender-constrained token is refused, as a `cnf` JWT is.
 *
 * `findToken` exists so tests can stand in for the token store.
 */
export async function verifyOpaqueOidcAccessToken(
  token: string,
  findToken: (token: string) => Promise<StoredAccessToken | undefined> = findProviderAccessToken,
): Promise<ResourceServerOutcome> {
  if (token.includes(".")) {
    return { status: "invalid", reason: "not an opaque access token" };
  }
  let accessToken: StoredAccessToken | undefined;
  try {
    accessToken = await findToken(token);
  } catch (error) {
    return {
      status: "unavailable",
      reason: `the token store could not be read: ${errorMessage(error)}`,
    };
  }
  if (!accessToken) {
    return { status: "invalid", reason: "the opaque access token is not known" };
  }
  if (accessToken.isSenderConstrained?.()) {
    return { status: "invalid", reason: "the token is sender-constrained" };
  }
  const refusal = audienceAfterWindowRefusal(accessToken.aud);
  if (refusal) return refusal;

  const accountId =
    typeof accessToken.accountId === "string" ? accessToken.accountId : null;
  const scope = typeof accessToken.scope === "string" ? accessToken.scope : "";
  const clientId =
    typeof accessToken.clientId === "string" ? accessToken.clientId : null;
  const jti = typeof accessToken.jti === "string" ? accessToken.jti : token;
  return {
    status: "valid",
    auth: {
      userId: accountId,
      endUserId: null,
      appId: clientId,
      sessionId: jti,
      scopes: oidcScopesFromSpaceList(scope),
      tokenHash: "",
      source: "oidc",
    },
  };
}

/** Looks up the app an M2M client belongs to; null when it is linked to none. */
export type M2mAppResolver = (m2mClientId: string) => Promise<{ publicClientId: string } | null>;

async function linkedM2mApp(m2mClientId: string): Promise<{ publicClientId: string } | null> {
  const { resolveLinkedM2mApp } = await import("@/lib/oidc/mint-user-signer-token");
  return resolveLinkedM2mApp(m2mClientId);
}

/**
 * `auth.appId` is the app's public `app_…` client id, which is what route
 * guards compare with the path. A `client_credentials` token carries the
 * app's confidential `m2m_…` client id instead, so it is resolved to its
 * public sibling here, as `authenticateAppClient` does for Basic auth. An
 * M2M client linked to no app keeps its own id and matches no app path.
 *
 * `resolve` exists so tests can stand in for the database.
 */
export async function resolvePublicAppId(
  outcome: ResourceServerOutcome,
  resolve: M2mAppResolver = linkedM2mApp,
): Promise<ResourceServerOutcome> {
  if (outcome.status !== "valid" || !outcome.auth.appId?.startsWith("m2m_")) return outcome;
  try {
    const app = await resolve(outcome.auth.appId);
    if (!app) return outcome;
    return { ...outcome, auth: { ...outcome.auth, appId: app.publicClientId } };
  } catch (error) {
    return {
      status: "unavailable",
      reason: `the client's app could not be read: ${errorMessage(error)}`,
    };
  }
}

/** Read the bearer credential of a request, or null when there is none. */
export function readBearerToken(
  request: Pick<Request, "headers">,
): string | null {
  // RFC 9110 §11.1: the scheme name is case-insensitive; the token is left as sent.
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !/^bearer /i.test(authHeader)) return null;
  return authHeader.slice(7).trim() || null;
}

/**
 * Verify any bearer credential presented to a resource surface: a `pmth_*`
 * session token first, then a JWT or opaque OIDC access token. The outcome
 * distinguishes a bad credential (`invalid`) from an unreachable key source
 * or token store (`unavailable`); it never throws.
 *
 * `findSession` exists so tests can stand in for the session store.
 */
export async function verifyBearerCredential(
  token: string,
  findSession: typeof validateBearerToken = validateBearerToken,
): Promise<ResourceServerOutcome> {
  let session: Awaited<ReturnType<typeof validateBearerToken>>;
  try {
    session = await findSession(token);
  } catch (error) {
    return {
      status: "unavailable",
      reason: `the session store could not be read: ${errorMessage(error)}`,
    };
  }
  if (session) {
    return {
      status: "valid",
      auth: {
        userId: session.userId,
        endUserId: session.endUserId,
        appId: session.appId,
        sessionId: session.sessionId,
        scopes: session.scopes,
        tokenHash: session.tokenHash,
        source: "session",
      },
    };
  }
  if (token.split(".").length === 3) {
    return resolvePublicAppId(await verifyResourceServerJwt(token));
  }
  return resolvePublicAppId(await verifyOpaqueOidcAccessToken(token));
}