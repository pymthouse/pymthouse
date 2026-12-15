import { cookies } from "next/headers";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { users } from "@/db/schema";
import { normalizeTimeZone } from "@/lib/billing-utils";
import { BROWSER_TIMEZONE_COOKIE } from "@/components/BrowserTimezoneCookie";

/**
 * The timezone usage views bucket days in, for a signed-in browser viewer.
 *
 * Priority: the saved override on the user row, then the browser timezone
 * cookie, then UTC. Both sources are untrusted, so each value goes through
 * `normalizeTimeZone`; anything invalid falls through to the next source.
 *
 * Known limit: a user who is already signed in and opens an identity page
 * first after the release sees UTC until the next page load (the cookie is
 * written by a client effect).
 */
export async function resolveViewerTimeZone(userId?: string | null): Promise<string> {
  if (userId) {
    const rows = await db
      .select({ timezone: users.timezone })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const saved = normalizeTimeZone(rows[0]?.timezone);
    if (saved) return saved;
  }
  const cookieStore = await cookies();
  const raw = cookieStore.get(BROWSER_TIMEZONE_COOKIE)?.value;
  return normalizeTimeZone(raw) ?? "UTC";
}