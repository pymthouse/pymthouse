import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import type { Session } from "next-auth";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/next-auth-options";
import { resolveAdminUser } from "@/lib/admin-auth";
import {
  authenticateAppClient,
  authenticateRequest,
  authenticateRequestOutcome,
  hasScope,
  type AuthResult,
} from "@/lib/auth";
import { BEARER_CHALLENGE } from "@/lib/oidc/resource-server";
import type { users } from "@/db/schema";

export type PlatformUser = typeof users.$inferSelect;

export type GuardFailure = { ok: false; response: NextResponse };
export type GuardSuccess<T> = { ok: true; context: T };
export type GuardResult<T> = GuardSuccess<T> | GuardFailure;

export type AdminContext = {
  admin: PlatformUser;
};

export type SessionRoleContext = {
  session: Session;
  userId: string;
  role: string;
};

export type BearerScopeContext = {
  auth: AuthResult;
};

export type AppClientContext = {
  clientId: string;
  appId: string;
  scopes: string;
};

export function jsonUnauthorized(message = "Unauthorized"): GuardFailure {
  // RFC 6750 §3.1: a 401 on a bearer-protected surface carries the challenge.
  return {
    ok: false,
    response: NextResponse.json({ error: message }, {
      status: 401,
      headers: { "WWW-Authenticate": BEARER_CHALLENGE },
    }),
  };
}

export function jsonForbidden(message = "Forbidden"): GuardFailure {
  return {
    ok: false,
    response: NextResponse.json({ error: message }, { status: 403 }),
  };
}

/** A credential outcome that admits nobody, as the resource server reports it. */
export type RefusedCredential = { status: "invalid" | "unavailable"; reason: string };

/**
 * The one answer for a bearer credential that admits nobody: 401 with the
 * RFC 6750 challenge when it is missing (`null`) or bad, 503 when it could not
 * be verified. Every guard on the bearer surfaces answers through this.
 */
export function bearerCredentialFailure(refused: RefusedCredential | null): GuardFailure {
  if (!refused) return jsonUnauthorized("Unauthorized: missing bearer credential");
  if (refused.status === "unavailable") return jsonServiceUnavailable(refused.reason);
  return jsonUnauthorized("Unauthorized: invalid or expired token");
}

/**
 * 503 when the resource server could not read its key source or token store:
 * a bad credential is never reported as unavailable, and an unavailable
 * verification is never reported as a bad credential (builder-core's rule).
 */
export function jsonServiceUnavailable(reason: string): GuardFailure {
  console.error("[resource-server] credential verification unavailable:", reason);
  return {
    ok: false,
    response: NextResponse.json(
      { error: "Service unavailable: identity provider could not be reached" },
      { status: 503 },
    ),
  };
}

export async function requireAdmin(
  request: NextRequest,
): Promise<GuardResult<AdminContext>> {
  const resolution = await resolveAdminUser(request);
  if (resolution.status === "unavailable") {
    return jsonServiceUnavailable(resolution.reason);
  }
  if (resolution.status !== "admin") {
    return jsonUnauthorized();
  }
  return { ok: true, context: { admin: resolution.user } };
}

export async function requireSessionRole(
  roles: readonly string[],
): Promise<GuardResult<SessionRoleContext>> {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return jsonUnauthorized();
  }

  const sessionUser = session.user as Record<string, unknown>;
  const userId = sessionUser.id;
  const role = sessionUser.role;

  if (typeof userId !== "string" || typeof role !== "string") {
    return jsonUnauthorized();
  }

  if (!roles.includes(role)) {
    return jsonForbidden();
  }

  return { ok: true, context: { session, userId, role } };
}

export async function requireBearerScope(
  request: NextRequest,
  requiredScope: string,
): Promise<GuardResult<BearerScopeContext>> {
  const outcome = await authenticateRequestOutcome(request);
  if (outcome?.status !== "valid") {
    return bearerCredentialFailure(outcome);
  }
  const auth = outcome.auth;
  if (!hasScope(auth.scopes, requiredScope)) {
    return jsonForbidden(`Forbidden: requires '${requiredScope}' scope`);
  }
  return { ok: true, context: { auth } };
}

export async function requireAppClient(
  request: Request,
  requiredScope?: string,
): Promise<GuardResult<AppClientContext>> {
  const clientAuth = await authenticateAppClient(request);
  if (!clientAuth) {
    return jsonUnauthorized();
  }

  if (requiredScope && !hasScope(clientAuth.scopes, requiredScope)) {
    return jsonForbidden(`Forbidden: requires '${requiredScope}' scope`);
  }

  return { ok: true, context: clientAuth };
}

export async function resolveBearerAuth(
  request: NextRequest,
): Promise<AuthResult | null> {
  return authenticateRequest(request);
}

type AdminHandler = (
  request: NextRequest,
  context: AdminContext,
) => Promise<NextResponse> | NextResponse;

type AdminParamsHandler<P extends Record<string, string>> = (
  request: NextRequest,
  routeContext: { params: Promise<P> },
  context: AdminContext,
) => Promise<NextResponse> | NextResponse;

type SessionRoleHandler = (
  request: NextRequest,
  context: SessionRoleContext,
) => Promise<NextResponse> | NextResponse;

type SessionRoleParamsHandler<P extends Record<string, string>> = (
  request: NextRequest,
  routeContext: { params: Promise<P> },
  context: SessionRoleContext,
) => Promise<NextResponse> | NextResponse;

export function withAdminGuard(handler: AdminHandler) {
  return async (request: NextRequest) => {
    const guard = await requireAdmin(request);
    if (!guard.ok) {
      return guard.response;
    }
    return handler(request, guard.context);
  };
}

export function withAdminGuardParams<P extends Record<string, string>>(
  handler: AdminParamsHandler<P>,
) {
  return async (
    request: NextRequest,
    routeContext: { params: Promise<P> },
  ) => {
    const guard = await requireAdmin(request);
    if (!guard.ok) {
      return guard.response;
    }
    return handler(request, routeContext, guard.context);
  };
}

export function withSessionRoleGuard(
  roles: readonly string[],
  handler: SessionRoleHandler,
) {
  return async (request: NextRequest) => {
    const guard = await requireSessionRole(roles);
    if (!guard.ok) {
      return guard.response;
    }
    return handler(request, guard.context);
  };
}

export function withSessionRoleGuardParams<P extends Record<string, string>>(
  roles: readonly string[],
  handler: SessionRoleParamsHandler<P>,
) {
  return async (
    request: NextRequest,
    routeContext: { params: Promise<P> },
  ) => {
    const guard = await requireSessionRole(roles);
    if (!guard.ok) {
      return guard.response;
    }
    return handler(request, routeContext, guard.context);
  };
}

export function withSessionAdminGuard(handler: SessionRoleHandler) {
  return withSessionRoleGuard(["admin"], handler);
}

export function withSessionAdminGuardParams<P extends Record<string, string>>(
  handler: SessionRoleParamsHandler<P>,
) {
  return withSessionRoleGuardParams(["admin"], handler);
}
