/** Paging read from URL parameters, shared by the management views. No server imports. */

/** One URL parameter as Next.js delivers it: one value, a repeated value, or absent. */
type ParamValue = string | string[] | null | undefined;

/** A URL parameter as one string: the first value when it was repeated. */
export function firstParam(raw: ParamValue): string | undefined {
  return (Array.isArray(raw) ? raw[0] : raw) ?? undefined;
}

/** A whole number of at least 1 and at most `max`; anything unreadable is `fallback`. */
export function positiveInt(raw: ParamValue, fallback: number, max: number): number {
  const parsed = Number.parseInt(firstParam(raw) ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/** A page number from a URL parameter; anything unreadable is the first page. */
export function pageNumber(raw: ParamValue): number {
  return positiveInt(raw, 1, Number.MAX_SAFE_INTEGER);
}

export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}
