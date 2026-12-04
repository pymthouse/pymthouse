/**
 * Which OIDC signing keys a deployment trusts. Pure: no database, no clock.
 *
 * - The active key signs and is always trusted. It comes first, because some
 *   verifiers only take the first RSA key of the published set.
 * - A rotated key stays trusted for a grace period, so tokens it signed just
 *   before the rotation keep verifying until they expire. After that it is
 *   neither published nor trusted, and rotation deletes it.
 * - A revoked key is deleted outright: it has no row, so nothing can trust it.
 */

export type SigningKeyRecord = {
  kid: string;
  active: number;
  createdAt: string;
  rotatedAt: string | null;
};

/** Allowance for clock skew between this deployment and token verifiers. */
export const SIGNING_KEY_CLOCK_SKEW_SECONDS = 5 * 60;

/**
 * How long a rotated key stays trusted: the longest lifetime of any token it
 * can have signed, plus clock skew.
 */
export function rotationGraceSeconds(longestTokenLifetimeSeconds: number): number {
  return longestTokenLifetimeSeconds + SIGNING_KEY_CLOCK_SKEW_SECONDS;
}

function timeMs(iso: string | null): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
}

function withinGrace(row: SigningKeyRecord, nowMs: number, graceSeconds: number): boolean {
  const rotatedMs = timeMs(row.rotatedAt);
  // A rotated key with no usable rotation time is not trusted: fail closed.
  return Number.isFinite(rotatedMs) && nowMs - rotatedMs < graceSeconds * 1000;
}

/** Trusted keys, active ones first (newest first), then rotated ones (most recently rotated first). */
export function selectTrustedSigningKeys<T extends SigningKeyRecord>(
  rows: readonly T[],
  nowMs: number,
  graceSeconds: number,
): T[] {
  const active = rows
    .filter((row) => row.active === 1)
    .sort((a, b) => timeMs(b.createdAt) - timeMs(a.createdAt));
  const rotated = rows
    .filter((row) => row.active !== 1 && withinGrace(row, nowMs, graceSeconds))
    .sort((a, b) => timeMs(b.rotatedAt) - timeMs(a.rotatedAt));
  return [...active, ...rotated];
}

/** Rotated keys past their grace period: no longer trusted, safe to delete. */
export function selectExpiredSigningKeys<T extends SigningKeyRecord>(
  rows: readonly T[],
  nowMs: number,
  graceSeconds: number,
): T[] {
  return rows.filter((row) => row.active !== 1 && !withinGrace(row, nowMs, graceSeconds));
}

/** True when revoking `kid` would leave no active key, so a replacement must be created first. */
export function revocationNeedsReplacement(
  rows: readonly SigningKeyRecord[],
  kid: string,
): boolean {
  return !rows.some((row) => row.active === 1 && row.kid !== kid);
}
