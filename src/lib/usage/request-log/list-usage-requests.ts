/**
 * A request log over every source: each app's requests are read by its own usage reader
 * (`usageReaderForApp`), and the rows from all of them are paged as one list.
 */
import { calendarMonthBoundsUtc } from "@/lib/billing-utils";
import { isOpenMeterEnabled, requireOpenMeterForUsageReads } from "@/lib/openmeter/constants";
import { pageRequestRows } from "@/lib/usage/request-log/page-request-rows";
import type { UsageRequestPage } from "@/lib/usage/request-log/request-row";
import type { RequestLogRange, RequestLogScope } from "@/lib/usage/request-log/request-scope";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";
import { defaultUsageReaderDeps, usageReaderForApp } from "@/lib/usage/readers/usage-reader-for-app";

export type UsageRequestQuery = {
  /** ISO times; the current UTC month when omitted. */
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string | null;
  manifestId?: string | null;
  gatewayRequestIds?: readonly string[] | null;
};

export type RequestLogDeps = {
  readerForApp: (clientId: string) => Promise<UsageReader>;
  /** Every reader, for a scope that names no apps. */
  readers: readonly UsageReader[];
  configured: () => boolean;
};

export const defaultRequestLogDeps: RequestLogDeps = {
  readerForApp: (clientId) => usageReaderForApp(clientId),
  readers: [defaultUsageReaderDeps.signedTickets, defaultUsageReaderDeps.jobEvents],
  configured: () => requireOpenMeterForUsageReads() && isOpenMeterEnabled(),
};

type ReaderPart = { reader: UsageReader; scope: RequestLogScope };

async function groupByReader(
  clientIds: readonly string[],
  deps: RequestLogDeps,
): Promise<Map<UsageReader, string[]>> {
  const unique = [...new Set(clientIds.map((id) => id.trim()).filter(Boolean))];
  const readers = await Promise.all(unique.map((id) => deps.readerForApp(id)));
  const groups = new Map<UsageReader, string[]>();
  unique.forEach((id, index) => {
    const reader = readers[index];
    groups.set(reader, [...(groups.get(reader) ?? []), id]);
  });
  return groups;
}

/** The scope cut into one part per reader, each holding only that reader's apps. */
async function partsByReader(scope: RequestLogScope, deps: RequestLogDeps): Promise<ReaderPart[]> {
  switch (scope.kind) {
    case "end_user":
      return [{ reader: await deps.readerForApp(scope.clientId), scope }];
    case "admin": {
      if (scope.clientIds === null) return deps.readers.map((reader) => ({ reader, scope }));
      const groups = await groupByReader(scope.clientIds, deps);
      return [...groups].map(([reader, clientIds]) => ({ reader, scope: { ...scope, clientIds } }));
    }
    case "developer": {
      const [managed, member] = await Promise.all([
        groupByReader(scope.managedClientIds, deps),
        groupByReader(scope.memberClientIds, deps),
      ]);
      const readers = new Set([...managed.keys(), ...member.keys()]);
      return [...readers].map((reader) => ({
        reader,
        scope: {
          ...scope,
          managedClientIds: managed.get(reader) ?? [],
          memberClientIds: member.get(reader) ?? [],
        },
      }));
    }
  }
}

export async function listUsageRequests(
  scope: RequestLogScope,
  query: UsageRequestQuery,
  deps: RequestLogDeps = defaultRequestLogDeps,
): Promise<UsageRequestPage> {
  const cycle = calendarMonthBoundsUtc(new Date());
  const range: RequestLogRange = {
    from: query.from?.trim() || cycle.start,
    to: query.to?.trim() || cycle.end,
  };
  const parts = await partsByReader(scope, deps);
  const reads = await Promise.all(parts.map((part) => part.reader.requestRows(part.scope, range)));
  const ids = query.gatewayRequestIds?.map((id) => id.trim()).filter(Boolean) ?? [];
  const page = pageRequestRows(
    reads.flatMap((read) => read.rows),
    {
      limit: query.limit,
      cursor: query.cursor,
      filters: { manifestId: query.manifestId, gatewayRequestIds: ids.length > 0 ? new Set(ids) : null },
    },
  );
  const openMeterConfigured = reads.length > 0 ? reads.some((read) => read.configured) : deps.configured();
  return { ...page, openMeterConfigured, complete: reads.every((read) => read.complete) };
}
