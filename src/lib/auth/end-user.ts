import { and, eq } from "drizzle-orm";

import {
  resolveActiveAppApiKeyFromBearer,
  splitCompositeApiKey,
} from "@/lib/app-api-keys";
import { db } from "@/db/index";
import { appUsers, developerApps, oidcClients } from "@/db/schema";
import {
  resolveSubjectFromPayload,
  SubjectAccessTokenResolveError,
} from "@/lib/oidc/resolve-subject-access-token";
import { readBearerToken, verifyResourceServerJwt } from "@/lib/oidc/resource-server";

export type EndUserAuth = {
  publicClientId: string;
  developerAppId: string;
  externalUserId: string;
};

/**
 * The end user a bearer credential names, or why it names nobody: `invalid`
 * for a bad credential (401) and `unavailable` when the key source or key
 * store could not be read (503 — never 401).
 */
export type EndUserOutcome =
  | { status: "valid"; auth: EndUserAuth }
  | { status: "invalid"; reason: string }
  | { status: "unavailable"; reason: string };

/**
 * Reject client-supplied subject overrides on end-user self-serve routes.
 * Subject is always taken from the Bearer credential.
 */
export function endUserSubjectOverrideError(
  searchParams: URLSearchParams,
  resourceLabel: string,
): Response | null {
  if (
    searchParams.has("externalUserId") ||
    searchParams.has("external_user_id") ||
    searchParams.has("userId")
  ) {
    return Response.json(
      {
        error: `userId/externalUserId are not allowed; ${resourceLabel} is scoped to the authenticated user`,
      },
      { status: 400 },
    );
  }
  return null;
}

function readTokenClientId(payload: Record<string, unknown>): string | null {
  const clientId = payload.client_id;
  if (typeof clientId === "string" && clientId.trim()) {
    return clientId.trim();
  }
  const azp = payload.azp;
  if (typeof azp === "string" && azp.trim()) {
    return azp.trim();
  }
  return null;
}

function readExternalUserIdClaim(payload: Record<string, unknown>): string | null {
  const fromClaim = payload.external_user_id;
  if (typeof fromClaim === "string" && fromClaim.trim()) {
    return fromClaim.trim();
  }
  return null;
}

async function resolveDeveloperAppFromPublicClient(
  publicClientId: string,
): Promise<{ appId: string } | null> {
  const rows = await db
    .select({ appId: developerApps.id })
    .from(developerApps)
    .innerJoin(oidcClients, eq(developerApps.oidcClientId, oidcClients.id))
    .where(eq(oidcClients.clientId, publicClientId))
    .limit(1);
  return rows[0] ?? null;
}

async function resolveSignerJwtEndUser(
  payload: Record<string, unknown>,
): Promise<EndUserAuth | null> {
  const publicClientId = readTokenClientId(payload);
  const externalUserId =
    readExternalUserIdClaim(payload) ||
    (typeof payload.sub === "string" && payload.user_type === "external_user"
      ? payload.sub.trim()
      : null);
  if (!publicClientId || !externalUserId) {
    return null;
  }

  const developerApp = await resolveDeveloperAppFromPublicClient(publicClientId);
  if (!developerApp) {
    return null;
  }

  const appUserRows = await db
    .select({ externalUserId: appUsers.externalUserId })
    .from(appUsers)
    .where(
      and(
        eq(appUsers.clientId, developerApp.appId),
        eq(appUsers.externalUserId, externalUserId),
        eq(appUsers.status, "active"),
      ),
    )
    .limit(1);
  if (!appUserRows[0]) {
    return null;
  }

  return {
    publicClientId,
    developerAppId: developerApp.appId,
    externalUserId,
  };
}

export type AuthenticateEndUserOptions = {
  /** When set, credential must bind to this public `app_…` client id. */
  expectedPublicClientId?: string;
};

function bindExpectedPublicClientId(
  auth: EndUserAuth,
  expectedPublicClientId: string,
): EndUserOutcome {
  if (expectedPublicClientId && auth.publicClientId !== expectedPublicClientId) {
    return { status: "invalid", reason: "the credential is for another app" };
  }
  return { status: "valid", auth };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * Authenticate an end-user Bearer credential for app-scoped self-serve routes.
 * Accepts bare `pmth_*` / hex app API keys, optional composite `app_*_*`,
 * programmatic user JWTs, and signer JWTs. Subject is always from the token.
 * Returns null when the request carries no bearer credential.
 */
export async function authenticateEndUserOutcome(
  request: Request,
  options?: AuthenticateEndUserOptions,
): Promise<EndUserOutcome | null> {
  const token = readBearerToken(request);
  if (!token) {
    return null;
  }

  const expected = options?.expectedPublicClientId?.trim() || "";

  // Prefer API-key shape when composite or clearly a stored key (not a JWT).
  const looksLikeJwt = token.split(".").length === 3;
  const composite = splitCompositeApiKey(token);
  if (
    composite ||
    (!looksLikeJwt && (token.startsWith("pmth_") || /^[a-f0-9]+$/i.test(token)))
  ) {
    let resolved: Awaited<ReturnType<typeof resolveActiveAppApiKeyFromBearer>>;
    try {
      resolved = await resolveActiveAppApiKeyFromBearer(token);
    } catch (error) {
      return {
        status: "unavailable",
        reason: `the API key store could not be read: ${errorMessage(error)}`,
      };
    }
    if (resolved) {
      return bindExpectedPublicClientId(
        {
          publicClientId: resolved.publicClientId,
          developerAppId: resolved.developerAppId,
          externalUserId: resolved.externalUserId,
        },
        expected,
      );
    }
    if (composite || !looksLikeJwt) {
      return { status: "invalid", reason: "the API key is not active" };
    }
  }

  const verified = await verifyResourceServerJwt(token);
  if (verified.status !== "valid") {
    return verified;
  }
  if (!verified.payload) {
    return { status: "invalid", reason: "the credential is not a JWT" };
  }
  const rec = verified.payload as Record<string, unknown>;

  // Signer JWTs carry external_user_id / user_type=external_user with sub=external id.
  const signerResolved = await resolveSignerJwtEndUser(rec);
  if (signerResolved) {
    return bindExpectedPublicClientId(signerResolved, expected);
  }

  // Resolve from the payload just verified: re-verifying would apply the
  // token-exchange grant's issuer-only audience and refuse a resource-audience
  // token the resource server accepted.
  try {
    const resolved = await resolveSubjectFromPayload(rec);
    return bindExpectedPublicClientId(
      {
        publicClientId: resolved.publicClientId,
        developerAppId: resolved.developerAppId,
        externalUserId: resolved.externalUserId,
      },
      expected,
    );
  } catch (err) {
    if (err instanceof SubjectAccessTokenResolveError) {
      return { status: "invalid", reason: err.message };
    }
    throw err;
  }
}

/**
 * {@link authenticateEndUserOutcome} collapsed to the end user or null, for
 * callers that try other credential kinds next (the MCP server). Routes that
 * answer HTTP directly use the outcome, so an outage is a 503.
 */
export async function authenticateEndUser(
  request: Request,
  options?: AuthenticateEndUserOptions,
): Promise<EndUserAuth | null> {
  const outcome = await authenticateEndUserOutcome(request, options);
  return outcome?.status === "valid" ? outcome.auth : null;
}
