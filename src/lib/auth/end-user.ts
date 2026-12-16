import { and, eq } from "drizzle-orm";

import {
  resolveActiveAppApiKeyFromBearer,
  splitCompositeApiKey,
} from "@/lib/app-api-keys";
import { db } from "@/db/index";
import { appUsers, developerApps, oidcClients } from "@/db/schema";
import {
  resolveSubjectAccessToken,
  SubjectAccessTokenResolveError,
} from "@/lib/oidc/resolve-subject-access-token";
import { verifyResourceServerJwt } from "@/lib/oidc/resource-server";

export type EndUserAuth = {
  publicClientId: string;
  developerAppId: string;
  externalUserId: string;
};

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

function readBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice("Bearer ".length).trim();
  return token || null;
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
): EndUserAuth | null {
  if (expectedPublicClientId && auth.publicClientId !== expectedPublicClientId) {
    return null;
  }
  return auth;
}

/**
 * Authenticate an end-user Bearer credential for app-scoped self-serve routes.
 * Accepts bare `pmth_*` / hex app API keys, optional composite `app_*_*`,
 * programmatic user JWTs, and signer JWTs. Subject is always from the token.
 */
export async function authenticateEndUser(
  request: Request,
  options?: AuthenticateEndUserOptions,
): Promise<EndUserAuth | null> {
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
    const resolved = await resolveActiveAppApiKeyFromBearer(token);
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
      return null;
    }
  }

  const verified = await verifyResourceServerJwt(token);
  if (verified.status !== "valid" || !verified.payload) {
    return null;
  }
  const rec = verified.payload as Record<string, unknown>;

  // Signer JWTs carry external_user_id / user_type=external_user with sub=external id.
  const signerResolved = await resolveSignerJwtEndUser(rec);
  if (signerResolved) {
    return bindExpectedPublicClientId(signerResolved, expected);
  }

  try {
    const resolved = await resolveSubjectAccessToken(token);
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
      return null;
    }
    throw err;
  }
}
