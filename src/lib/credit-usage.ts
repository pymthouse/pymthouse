/** How much of a credit has been used, for the usage bars on the billing page. */

/** `used` as a percentage of `of`, kept between 0 and 100, to two places; 0 when nothing was granted. */
export function usedPercent(used: bigint, of: bigint): number {
  if (of <= 0n) return 0;
  const pct = Number((used * 10_000n) / of) / 100;
  return Math.min(100, Math.max(0, pct));
}

export type UsageBarTone = "ok" | "near_exhausted" | "exhausted";

/** Exhausted once nothing is left; near exhausted from 90% used. */
export function usageBarTone(pct: number, hasBalance: boolean): UsageBarTone {
  if (!hasBalance) return "exhausted";
  return pct >= 90 ? "near_exhausted" : "ok";
}

/** A percentage as the bar's caption shows it: whole from 10%, one place below. */
export function formatUsedPercent(pct: number): string {
  return pct >= 10 ? pct.toFixed(0) : pct.toFixed(1);
}
