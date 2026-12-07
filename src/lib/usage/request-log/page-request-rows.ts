/**
 * Paging for a request log assembled from every source's rows: filtered, newest first, each request
 * once, then cut by an offset cursor. Sources return all their rows in the range, so one cursor walks
 * them all as a single list.
 */
import type { UsageRequestRow } from "@/lib/usage/request-log/request-row";

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 50;

type OffsetCursor = { offset: number };

export type RequestRowFilters = {
  /** Only the requests of this stream session; a request without one counts as `unknown`. */
  manifestId?: string | null;
  /** Only these request ids. A lookup by id always starts at the first row. */
  gatewayRequestIds?: ReadonlySet<string> | null;
};

export function clampRequestPageLimit(limit?: number): number {
  if (limit == null || !Number.isFinite(limit)) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(limit)));
}

export function encodeOffsetCursor(cursor: OffsetCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** The offset a cursor names; 0 for none or a malformed one. */
export function decodeOffsetCursor(raw?: string | null): number {
  if (!raw?.trim()) {
    return 0;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8")) as OffsetCursor;
    if (typeof parsed.offset === "number" && Number.isFinite(parsed.offset) && parsed.offset >= 0) {
      return Math.trunc(parsed.offset);
    }
  } catch {
    // ignore malformed cursors
  }
  return 0;
}

function matchesFilters(row: UsageRequestRow, filters: RequestRowFilters): boolean {
  const ids = filters.gatewayRequestIds;
  if (ids && ids.size > 0 && !ids.has(row.gatewayRequestId)) {
    return false;
  }
  const manifestId = filters.manifestId?.trim();
  if (!manifestId) return true;
  return (row.manifestId?.trim() || "unknown") === manifestId;
}

/** Newest first, ties by event id, so a page never shifts while the range is unchanged. */
function compareNewestFirst(a: UsageRequestRow, b: UsageRequestRow): number {
  return b.time.localeCompare(a.time) || b.eventId.localeCompare(a.eventId);
}

export function pageRequestRows(
  rows: readonly UsageRequestRow[],
  page: { limit?: number; cursor?: string | null; filters?: RequestRowFilters },
): { items: UsageRequestRow[]; nextCursor: string | null } {
  const filters = page.filters ?? {};
  const limit = clampRequestPageLimit(page.limit);
  const byId = filters.gatewayRequestIds && filters.gatewayRequestIds.size > 0;
  const offset = byId ? 0 : decodeOffsetCursor(page.cursor);

  // Fan-out across subjects can return one request twice.
  const seen = new Set<string>();
  const ordered: UsageRequestRow[] = [];
  for (const row of rows.filter((item) => matchesFilters(item, filters)).toSorted(compareNewestFirst)) {
    const key = row.eventId || row.gatewayRequestId;
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(row);
  }

  const items = ordered.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  return {
    items,
    nextCursor: nextOffset < ordered.length ? encodeOffsetCursor({ offset: nextOffset }) : null,
  };
}
