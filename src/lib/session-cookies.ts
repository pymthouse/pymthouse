/** The browser's PymtHouse sign-in: the NextAuth session cookie, as it is named over HTTP and HTTPS. */
export const SESSION_COOKIE_NAMES = [
  "next-auth.session-token",
  "__Secure-next-auth.session-token",
] as const;

/** Whether a cookie holds the sign-in, or a numbered part of one too long for a single cookie. */
export function isSessionCookie(name: string): boolean {
  const base = name.replace(/\.\d+$/, "");
  return SESSION_COOKIE_NAMES.includes(
    base as (typeof SESSION_COOKIE_NAMES)[number],
  );
}
