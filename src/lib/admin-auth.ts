import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { eq } from "drizzle-orm";
import { authOptions } from "@/lib/next-auth-options";
import {
  authenticateRequestOutcome,
  hasScope,
  type AuthResult,
} from "@/lib/auth";
import { db } from "@/db/index";
import { users } from "@/db/schema";
import { isCustomerServiceOidcClient } from "@/lib/oidc/customer-service-id";

/**
 * Resolve the platform-admin user for a request, or null.
 *
 * Two authentication paths, both of which require `users.role === "admin"`:
 *  - Dashboard NextAuth session cookie.
 *  - `Authorization: Bearer` with the `admin` scope:
 *      - first-party `pmth_…` session tokens, or
 *      - OIDC access tokens (JWT / opaque) whose `client_id` is the reserved
 *        customer-service RP (`web_customer_service` / `CS_OIDC_CLIENT_ID`).
 *
 * The DB role is the source of truth on both paths; an admin-scoped token is
 * not sufficient on its own. Developer-app OIDC clients must not reach
 * `withAdminGuard` even if a platform admin consented to `admin`.
 */

function isAllowedAdminBearer(auth: AuthResult): boolean {
  if (!hasScope(auth.scopes, "admin") || !auth.userId) return false;
  if (auth.source === "oidc") {
    return isCustomerServiceOidcClient(auth.appId);
  }
  return true;
}

async function dashboardAdminSession() {
  try {
    return await getServerSession(authOptions);
  } catch {
    return null;
  }
}

/** The user with this id when they are a PymtHouse admin, else null. */
export async function findAdminUser(userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return user?.role === "admin" ? user : null;
}

export type AdminUser = NonNullable<Awaited<ReturnType<typeof findAdminUser>>>;

/**
 * Who the request is, as an admin: an admin user, nobody, or `unavailable`
 * when the bearer credential could not be verified (the key source or token
 * store is unreachable). Guards answer 503 for that, never 401.
 */
export type AdminResolution =
  | { status: "admin"; user: AdminUser }
  | { status: "none" }
  | { status: "unavailable"; reason: string };

export async function resolveAdminUser(request: NextRequest): Promise<AdminResolution> {
  const oauthSession = await dashboardAdminSession();
  if (oauthSession?.user) {
    const sessionUser = oauthSession.user as Record<string, unknown>;
    if (typeof sessionUser.id === "string") {
      const user = await findAdminUser(sessionUser.id);
      if (user) return { status: "admin", user };
    }
  }

  const outcome = await authenticateRequestOutcome(request);
  if (outcome?.status === "unavailable") {
    return { status: "unavailable", reason: outcome.reason };
  }
  if (outcome?.status !== "valid") return { status: "none" };
  const auth = outcome.auth;
  if (!isAllowedAdminBearer(auth) || !auth.userId) return { status: "none" };
  const user = await findAdminUser(auth.userId);
  return user ? { status: "admin", user } : { status: "none" };
}
