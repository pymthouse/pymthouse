import { db } from "@/db/index";
import { sessions, oidcClients, developerApps } from "@/db/schema";
import { eq, and, gt, or } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import type { NextRequest } from "next/server";
import { validateClientSecret } from "@/lib/oidc/clients";
import {
  readBearerToken,
  verifyBearerCredential,
  type ResourceServerOutcome,
} from "@/lib/oidc/resource-server";
import { hashToken } from "@/lib/token-hash";

export { hashToken };

const TOKEN_PREFIX = "pmth_";
const DEBUG_OIDC_LOGS = process.env.OIDC_DEBUG_LOGS === "1";

/**
 * RFC 6749 §2.3.1 Appendix B: Basic auth credentials are
 * `application/x-www-form-urlencoded` before base64. RFC-compliant clients
 * (e.g. oauth4webapi) percent-encode `_`, `-`, `.` as `%5F`, `%2D`, `%2E`;
 * we must URL-decode after base64. Idempotent for plain alnum strings.
 */
export function decodeBasicAuthComponent(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
}

export function generateBearerToken(): { token: string; hash: string } {
  const raw = randomBytes(32).toString("hex");
  const token = `${TOKEN_PREFIX}${raw}`;
  return { token, hash: hashToken(token) };
}

/**
 * Create a bearer token. Can be scoped to an admin user, an end user, or both.
 */
export async function createSession(opts: {
  userId?: string;
  endUserId?: string;
  appId?: string;
  label?: string;
  scopes?: string;
  expiresInDays?: number;
}): Promise<{ sessionId: string; token: string }> {
  const {
    userId,
    endUserId,
    appId,
    label,
    scopes = "sign:job",
    expiresInDays = 90,
  } = opts;

  return createSessionWithExpiryMs({
    userId,
    endUserId,
    appId,
    label,
    scopes,
    expiresInMs: expiresInDays * 24 * 60 * 60 * 1000,
  });
}

export async function createShortLivedSession(opts: {
  userId?: string;
  endUserId?: string;
  appId?: string;
  label?: string;
  scopes?: string;
  expiresInMinutes: number;
}): Promise<{ sessionId: string; token: string }> {
  const {
    userId,
    endUserId,
    appId,
    label,
    scopes = "sign:job",
    expiresInMinutes,
  } = opts;

  return createSessionWithExpiryMs({
    userId,
    endUserId,
    appId,
    label,
    scopes,
    expiresInMs: expiresInMinutes * 60 * 1000,
  });
}

async function createSessionWithExpiryMs(opts: {
  userId?: string;
  endUserId?: string;
  appId?: string;
  label?: string;
  scopes: string;
  expiresInMs: number;
}): Promise<{ sessionId: string; token: string }> {
  const { userId, endUserId, appId, label, scopes, expiresInMs } = opts;
  const safeExpiresInMs = Math.max(1, Math.floor(expiresInMs));

  const { token, hash } = generateBearerToken();
  const sessionId = uuidv4();
  const expiresAt = new Date(Date.now() + safeExpiresInMs).toISOString();

  await db.insert(sessions).values({
    id: sessionId,
    userId: userId || null,
    endUserId: endUserId || null,
    appId: appId || null,
    label: label || null,
    tokenHash: hash,
    scopes,
    expiresAt,
  });

  return { sessionId, token };
}

/**
 * Delete a session only if id, bearer token hash, and expiry still match.
 * Used to consume refresh tokens exactly once (two callers: one delete wins).
 */
export async function consumeSessionByIdAndToken(
  sessionId: string,
  token: string,
): Promise<AuthResult | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null;

  const hash = hashToken(token);
  const now = new Date().toISOString();

  const rows = await db
    .delete(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.tokenHash, hash),
        gt(sessions.expiresAt, now),
      ),
    )
    .returning();

  const row = rows[0];
  if (!row) return null;

  return {
    userId: row.userId,
    endUserId: row.endUserId,
    appId: row.appId || null,
    sessionId: row.id,
    label: row.label || null,
    scopes: row.scopes,
    tokenHash: hash,
    source: "session",
  };
}

export interface AuthResult {
  userId: string | null;
  endUserId: string | null;
  appId: string | null;
  sessionId: string;
  label?: string | null;
  scopes: string;
  tokenHash: string;
  /** `session` = `pmth_` row; `oidc` = issuer JWT or opaque access token. */
  source: "session" | "oidc";
}

/**
 * Validate a bearer token. Returns auth info including which end user
 * (if any) the token is scoped to.
 */
export async function validateBearerToken(token: string): Promise<AuthResult | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null;

  const hash = hashToken(token);
  const now = new Date().toISOString();

  const rows = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, hash), gt(sessions.expiresAt, now)))
    .limit(1);
  const session = rows[0];

  if (!session) return null;

  return {
    userId: session.userId,
    endUserId: session.endUserId,
    appId: session.appId || null,
    sessionId: session.id,
    label: session.label || null,
    scopes: session.scopes,
    tokenHash: hash,
    source: "session",
  };
}

export function hasScope(scopes: string, required: string): boolean {
  if (!scopes) return false;
  if (scopes === "admin") return true;
  return scopes
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(required);
}

export async function authenticateRequest(request: NextRequest): Promise<AuthResult | null> {
  const token = readBearerToken(request);
  if (!token) return null;

  const sessionResult = await validateBearerToken(token);
  if (sessionResult) return sessionResult;

  return null;
}

/**
 * Authenticate a request, supporting pmth_ session tokens and OIDC access
 * tokens (JWT or opaque). Every bearer credential is verified by the one
 * resource server (src/lib/oidc/resource-server.ts); this helper only maps
 * its outcome to AuthResult.
 */
export async function authenticateRequestAsync(request: NextRequest): Promise<AuthResult | null> {
  const token = readBearerToken(request);
  if (!token) return null;

  const outcome = await verifyBearerCredential(token);
  if (outcome.status === "valid") return outcome.auth;

  if (DEBUG_OIDC_LOGS) {
    const isJwtShaped = token.split(".").length === 3;
    console.warn(
      "[OIDC] bearer token rejected by the resource server:",
      outcome.status,
      outcome.reason,
      isJwtShaped ? "(JWT)" : "(opaque or session token?)",
    );
  }
  return null;
}

/**
 * The same verification as {@link authenticateRequestAsync}, keeping the
 * resource server's distinction between a bad credential (401) and an
 * unreachable key source or token store (503). Guards that answer HTTP
 * directly use this; the null-returning helpers above collapse it.
 */
export async function authenticateRequestOutcome(
  request: NextRequest,
): Promise<ResourceServerOutcome | null> {
  const token = readBearerToken(request);
  if (!token) return null;
  return verifyBearerCredential(token);
}

export async function requireAuth(
  request: NextRequest,
  requiredScope: string,
): Promise<AuthResult> {
  const outcome = await authenticateRequestOutcome(request);
  if (!outcome) {
    throw new AuthError("Unauthorized: missing bearer credential", 401);
  }
  if (outcome.status === "unavailable") {
    throw new AuthError("Unauthorized: the credential could not be verified", 503);
  }
  if (outcome.status === "invalid") {
    throw new AuthError("Unauthorized: invalid or expired token", 401);
  }
  const auth = outcome.auth;
  if (!hasScope(auth.scopes, requiredScope)) {
    throw new AuthError(
      `Forbidden: requires '${requiredScope}' scope`,
      403,
    );
  }
  return auth;
}

/**
 * Authenticate a request using client credentials (Basic auth or JSON body).
 */
export async function authenticateAppClient(request: Request): Promise<{
  clientId: string;
  appId: string;
  scopes: string;
} | null> {
  let clientId: string | null = null;
  let clientSecret: string | null = null;

  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.startsWith("Basic ")) {
    const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf-8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx > 0) {
      clientId = decodeBasicAuthComponent(decoded.slice(0, colonIdx));
      clientSecret = decodeBasicAuthComponent(decoded.slice(colonIdx + 1));
    }
  }

  if (!clientId || !clientSecret) {
    return null;
  }

  if (!(await validateClientSecret(clientId, clientSecret))) {
    return null;
  }

  const clientRows = await db
    .select()
    .from(oidcClients)
    .where(eq(oidcClients.clientId, clientId))
    .limit(1);
  const clientRow = clientRows[0];
  if (!clientRow) return null;

  const appRows = await db
    .select()
    .from(developerApps)
    .where(
      or(
        eq(developerApps.oidcClientId, clientRow.id),
        eq(developerApps.m2mOidcClientId, clientRow.id),
        eq(developerApps.webOidcClientId, clientRow.id),
      ),
    )
    .limit(1);
  const app = appRows[0];
  const oidcRowIdForAppId = app?.oidcClientId ?? app?.m2mOidcClientId ?? app?.webOidcClientId;
  if (!app || !oidcRowIdForAppId) return null;

  // Prefer the public (interactive) client row for appId; if only M2M is linked, use that row.
  const appIdRows = await db
    .select({ clientId: oidcClients.clientId })
    .from(oidcClients)
    .where(eq(oidcClients.id, oidcRowIdForAppId))
    .limit(1);
  const resolvedAppOidcClientId = appIdRows[0]?.clientId;
  if (!resolvedAppOidcClientId) return null;

  return {
    clientId,
    appId: resolvedAppOidcClientId,
    scopes: clientRow.allowedScopes,
  };
}

export class AuthError extends Error {
  status: number;
  constructor(
    message: string,
    status: number,
  ) {
    super(message);
    this.status = status;
  }
}
