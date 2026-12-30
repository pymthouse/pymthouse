/** Paging read from URL parameters, shared by the management views. No server imports. */

/** A URL parameter as one string: the first value when it was repeated. */
export function firstParam(raw: string | string[] | null | undefined): string | undefined {
  return (Array.isArray(raw) ? raw[0] : raw) ?? undefined;
}

/** A whole number of at least 1 and at most `max`; anything unreadable is `fallback`. */
export function positiveInt(raw: string | string[] | null | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(firstParam(raw) ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/** A page number from a URL parameter; anything unreadable is the first page. */
export function pageNumber(raw: string | string[] | null | undefined): number {
  return positiveInt(raw, 1, Number.MAX_SAFE_INTEGER);
}

export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}
