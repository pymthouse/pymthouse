/**
 * Keeps the provider's session in step with the browser's PymtHouse sign-in.
 *
 * A browser holds two sessions here: the PymtHouse sign-in (NextAuth), which the dashboard uses,
 * and node-oidc-provider's own, which lets apps in without asking again. The sign-in is the one
 * that counts. The provider's session lets nobody in without it, and ending the provider's
 * session (RP-Initiated Logout) ends the sign-in as well.
 */
import { NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { interactionPolicy } from "oidc-provider";
import type { KoaContextWithOIDC } from "oidc-provider";

import { getNextAuthSecret } from "@/lib/next-auth-secret";
import { asOidcAccountId } from "@/lib/oidc/consent-grant";
import { getPublicOrigin } from "@/lib/oidc/issuer-urls";
import { isSessionCookie } from "@/lib/session-cookies";

const { Check } = interactionPolicy;

function browserRequest(ctx: KoaContextWithOIDC): NextRequest {
  return new NextRequest(getPublicOrigin(), { headers: { cookie: ctx.get("cookie") } });
}

/** The account signed in to PymtHouse in this browser, or null. */
async function signedInAccountId(request: NextRequest): Promise<string | null> {
  const token = await getToken({ req: request, secret: getNextAuthSecret({ suppressDevWarning: true }) });
  return asOidcAccountId(token?.userId);
}

/**
 * Asks the person to sign in when the provider still has a session but the browser is signed out
 * of PymtHouse, or is signed in as someone else.
 */
export function browserSignInCheck() {
  return new Check(
    "pymthouse_sign_in",
    "the End-User is not signed in to PymtHouse as this account",
    "login_required",
    async (ctx) => {
      const { session, result } = ctx.oidc;
      // Without a session the provider asks anyway; a sign-in completed for this request is the answer.
      if (!session?.accountId || result?.login) return Check.NO_NEED_TO_PROMPT;
      return (await signedInAccountId(browserRequest(ctx))) === session.accountId
        ? Check.NO_NEED_TO_PROMPT
        : Check.REQUEST_PROMPT;
    },
  );
}

/** A cookie's `Set-Cookie` line that removes it. */
function expired(name: string): string {
  const secure = name.startsWith("__Secure-") ? "; Secure" : "";
  return `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * Provider middleware: once a person has confirmed signing out, ends their PymtHouse sign-in too.
 * Someone else's sign-in in the same browser is left alone, which is also what lets the provider
 * replace one account's session with another's in the middle of a sign-in.
 */
export async function endBrowserSignIn(ctx: KoaContextWithOIDC, next: () => Promise<void>): Promise<void> {
  await next();
  if (ctx.oidc?.route !== "end_session_confirm") return;
  // The provider destroys its session only on a confirmed sign-out; its types leave `destroyed` out.
  const session = ctx.oidc.session as (KoaContextWithOIDC["oidc"]["session"] & { destroyed?: boolean }) | undefined;
  if (!session?.destroyed || !session.accountId) return;

  const request = browserRequest(ctx);
  if ((await signedInAccountId(request)) !== session.accountId) return;
  for (const { name } of request.cookies.getAll()) {
    if (isSessionCookie(name)) ctx.append("Set-Cookie", expired(name));
  }
}
