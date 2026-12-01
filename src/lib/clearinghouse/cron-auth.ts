import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time check of `Authorization: Bearer <CRON_SECRET>`. Both sides are
 * hashed first so the comparison never leaks the secret's length.
 */
export function cronBearerAuthorized(authorization: string | null, secret: string | undefined): boolean {
  const expected = secret?.trim();
  if (!expected || !authorization?.startsWith("Bearer ")) {
    return false;
  }
  const given = authorization.slice("Bearer ".length).trim();
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(given), digest(expected));
}
