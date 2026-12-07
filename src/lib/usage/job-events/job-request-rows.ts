/**
 * The request log of `m4` apps: one row per job, from the `livepeer.job.delivered` and
 * `livepeer.job.cost` events a work engine sends to PymtHouse's hosted OpenMeter.
 *
 * Events are listed by subject, which is the payer's billing key. The subjects come from the job meters,
 * grouped by app, payer and subject, so only payers the scope allows are listed at all. Every event is
 * then matched on its own `attributes.client_id` and `attributes.external_user_id`, because one billing
 * key can pay for more than one payer.
 *
 * A job that was refused or failed has no delivered event, only cost events, so rows are keyed on the job.
 * A job's cost events are its first observation and then one per correction, each carrying the
 * difference, so its fee is their sum: what the wholesale meter adds for it.
 *
 * Staging and production send to one OpenMeter, so a log of every app is a log of this platform's apps.
 * A payer whose events can't be listed, or has more than one log reads, leaves the log incomplete
 * rather than failing it; only a log whose every payer failed is an error.
 */
import { db } from "@/db/index";
import { developerApps, oidcClients } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decimalToUnits } from "@/lib/clearinghouse/money";
import { getHostedOpenMeterClient } from "@/lib/openmeter/client";
import { openMeterUsesLiveNetworkInTests } from "@/lib/openmeter/constants";
import {
  JOB_COST_EVENT_TYPE,
  JOB_DELIVERED_EVENT_TYPE,
  LIVEPEER_JOB_DELIVERIES_METER,
  LIVEPEER_JOB_WHOLESALE_USD_METER,
} from "@/lib/openmeter/job-event-meters";
import {
  coerceIngestedEvents,
  loadAppNames,
  resolveViewerUsageSubjects,
} from "@/lib/openmeter/signed-ticket-events";
import type { UsageRequestRow } from "@/lib/usage/request-log/request-row";
import type { RequestLogRange, RequestLogScope, RequestRowsRead } from "@/lib/usage/request-log/request-scope";

/** Subjects listed for one log, the busiest first. */
const MAX_SUBJECTS = 40;
const EVENTS_PAGE_SIZE = 100;
/** Pages read per subject: 2,000 events, about a thousand jobs. */
const MAX_EVENT_PAGES = 20;
/** Atto-USD: cost events carry up to 18 decimal places. */
const ATTO_PLACES = 18;
const ATTO_PER_MICRO = 10n ** 12n;

export type JobEvent = {
  id?: string;
  type?: string;
  subject?: string;
  time?: string;
  data?: Record<string, unknown> | null;
};

/** One meter row grouped by app, payer and subject. */
export type JobPayerRow = {
  value?: number | null;
  groupBy?: Record<string, string | null | undefined> | null;
};

export type JobEventsPage = { events: JobEvent[]; nextCursor: string | null };

export type JobRequestDeps = {
  /** Job meter rows over the range, grouped by `client_id`, `external_user_id` and `subject`; null when not configured. */
  payerRows: (range: RequestLogRange) => Promise<JobPayerRow[] | null>;
  /** One page of a subject's job events in the range. */
  eventsPage: (subject: string, range: RequestLogRange, cursor: string | null) => Promise<JobEventsPage>;
  appNames: (clientIds: string[]) => Promise<Map<string, string>>;
  /** The identities a developer holds on apps they only use (`resolveViewerUsageSubjects`). */
  viewerIdentities: (userId: string) => Promise<Set<string>>;
  /** Every app of this platform, by public client id: what a log of every app covers. */
  platformClientIds: () => Promise<Set<string>>;
};

/** Which payers on which apps a scope may read: a pair is readable when any grant covers it. */
type Grant = { clientIds: ReadonlySet<string>; payers: ReadonlySet<string> | null };

function idSet(ids: readonly string[] | null | undefined): Set<string> | null {
  const kept = (ids ?? []).map((id) => id.trim()).filter(Boolean);
  return kept.length > 0 ? new Set(kept) : null;
}

function intersect(a: ReadonlySet<string>, b: ReadonlySet<string> | null): Set<string> {
  return new Set([...a].filter((id) => b === null || b.has(id)));
}

async function grantsFor(scope: RequestLogScope, deps: JobRequestDeps): Promise<Grant[]> {
  switch (scope.kind) {
    case "end_user":
      return [{ clientIds: new Set([scope.clientId.trim()]), payers: new Set([scope.externalUserId.trim()]) }];
    case "admin":
      return [
        {
          clientIds: idSet(scope.clientIds) ?? (await deps.platformClientIds()),
          payers: idSet(scope.externalUserIds),
        },
      ];
    case "developer": {
      const chosen = idSet(scope.externalUserIds);
      const managed = idSet(scope.managedClientIds);
      const member = idSet(scope.memberClientIds);
      const grants: Grant[] = [];
      if (managed) grants.push({ clientIds: managed, payers: chosen });
      if (member) {
        grants.push({ clientIds: member, payers: intersect(await deps.viewerIdentities(scope.userId), chosen) });
      }
      return grants;
    }
  }
}

function allowed(grants: readonly Grant[], clientId: string, payer: string): boolean {
  return grants.some(
    (grant) =>
      grant.clientIds.has(clientId) &&
      (grant.payers === null || grant.payers.has(payer)),
  );
}

function text(record: Record<string, unknown> | null | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function count(record: Record<string, unknown> | null | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function attributes(event: JobEvent): Record<string, unknown> {
  const value = event.data?.attributes;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** `12` and `5` as `12.5`; `12` alone when there is no fraction. */
function withFraction(integer: string, fraction: string): string {
  return fraction ? integer + "." + fraction : integer;
}

function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end -= 1;
  return digits.slice(0, end);
}

/** A decimal string, `1.07E-7` included, as plain digits: `0.000000107`. */
function plainDecimal(raw: string): string | null {
  const match = /^(-?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(raw);
  if (!match) return raw;
  const [, sign, whole, fraction = "", exponent] = match;
  const digits = `${whole}${fraction}`;
  const point = whole.length + Number(exponent);
  if (!Number.isSafeInteger(point) || Math.abs(point) > 64) return null;
  const padded = point <= 0 ? `${"0".repeat(1 - point)}${digits}` : digits.padEnd(point, "0");
  const at = Math.max(point, 1);
  const integer = padded.slice(0, at).replace(/^0+(?=\d)/, "");
  const rest = padded.slice(at);
  return sign + withFraction(integer, rest);
}

/** The billable fee of one cost event, in atto-USD; 0 when it has none. */
function billableAtto(event: JobEvent): bigint {
  const billable = event.data?.billable;
  const fee = billable && typeof billable === "object" ? text(billable as Record<string, unknown>, "fee_usd") : "";
  const plain = fee ? plainDecimal(fee) : null;
  if (!plain) return 0n;
  return decimalToUnits(plain, ATTO_PLACES, "half_up") ?? 0n;
}

/** Atto-USD as USD micros, exact: `159.350194589753`. */
function attoToMicrosString(atto: bigint): string {
  const negative = atto < 0n;
  const magnitude = negative ? -atto : atto;
  const fraction = trimTrailingZeros((magnitude % ATTO_PER_MICRO).toString().padStart(12, "0"));
  const micros = withFraction((magnitude / ATTO_PER_MICRO).toString(), fraction);
  return negative && micros !== "0" ? `-${micros}` : micros;
}

type JobEvents = { delivered?: JobEvent; costs: JobEvent[] };

function earliest(events: readonly JobEvent[]): string {
  const times = events.map((event) => event.time ?? "").filter(Boolean);
  return times.toSorted((a, b) => a.localeCompare(b))[0] ?? new Date(0).toISOString();
}

function jobRow(jobId: string, job: JobEvents, appNames: ReadonlyMap<string, string>): UsageRequestRow {
  const first = job.delivered ?? job.costs[0];
  const said = first.data ?? {};
  const clientId = text(attributes(first), "client_id");
  const usage = job.delivered?.data?.usage as Record<string, unknown> | undefined;
  const latestCost = job.costs.toSorted((a, b) => (count(b.data, "revision") ?? 0) - (count(a.data, "revision") ?? 0))[0];
  return {
    // Stable as cost corrections arrive, so pages don't shift: the delivery, else the first cost.
    time: job.delivered?.time ?? earliest(job.costs),
    clientId,
    appName: appNames.get(clientId),
    externalUserId: text(attributes(first), "external_user_id"),
    gatewayRequestId: jobId,
    pipeline: text(said, "app") || "unknown",
    modelId: text(said, "model") || "unknown",
    networkFeeUsdMicros: attoToMicrosString(job.costs.reduce((sum, cost) => sum + billableAtto(cost), 0n)),
    jobUsage: job.delivered
      ? {
          inputTokens: count(usage, "input_tokens"),
          outputTokens: count(usage, "output_tokens"),
          durationMs: count(job.delivered.data, "duration_ms"),
        }
      : undefined,
    jobState: job.delivered ? undefined : text(latestCost?.data, "state") || undefined,
    eventId: `job/${jobId}`,
  };
}

/** The subjects paying for readable pairs, the busiest first, and whether any were left out. */
function subjectsFor(rows: readonly JobPayerRow[], grants: readonly Grant[]): { subjects: string[]; complete: boolean } {
  const weight = new Map<string, number>();
  for (const row of rows) {
    const group = row.groupBy ?? {};
    const subject = group.subject?.trim();
    if (!subject || !allowed(grants, group.client_id?.trim() ?? "", group.external_user_id?.trim() ?? "")) continue;
    weight.set(subject, (weight.get(subject) ?? 0) + (row.value ?? 0));
  }
  const ranked = [...weight].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([subject]) => subject);
  const complete = ranked.length <= MAX_SUBJECTS;
  if (!complete) {
    console.warn("[job-request-rows] listing the busiest subjects only", { subjects: ranked.length, listed: MAX_SUBJECTS });
  }
  return { subjects: ranked.slice(0, MAX_SUBJECTS), complete };
}

/** A subject's events, newest first, and whether all of them were read. */
async function subjectEvents(
  subject: string,
  range: RequestLogRange,
  deps: JobRequestDeps,
): Promise<{ events: JobEvent[]; complete: boolean }> {
  const events: JobEvent[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const listed: JobEventsPage = await deps.eventsPage(subject, range, cursor);
    events.push(...listed.events);
    cursor = listed.nextCursor;
    if (!cursor) return { events, complete: true };
  }
  console.warn("[job-request-rows] subject has more job events than one log reads", {
    subject,
    read: events.length,
  });
  return { events, complete: false };
}

/** Every subject's events; a subject that fails is left out, unless every one fails. */
async function listSubjects(
  subjects: readonly string[],
  range: RequestLogRange,
  deps: JobRequestDeps,
): Promise<{ events: JobEvent[]; complete: boolean }> {
  const settled = await Promise.allSettled(subjects.map((subject) => subjectEvents(subject, range, deps)));
  const listed = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const failed = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (failed.length > 0 && listed.length === 0) {
    throw failed[0] instanceof Error ? failed[0] : new Error("job events could not be listed");
  }
  for (const reason of failed) {
    console.warn("[job-request-rows] a subject's job events could not be listed", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  }
  return {
    events: listed.flatMap((read) => read.events),
    complete: failed.length === 0 && listed.every((read) => read.complete),
  };
}

export async function collectJobRequestRows(
  scope: RequestLogScope,
  range: RequestLogRange,
  deps: JobRequestDeps,
): Promise<RequestRowsRead> {
  const payerRows = await deps.payerRows(range);
  if (payerRows === null) return { rows: [], configured: false, complete: true };
  const grants = await grantsFor(scope, deps);
  const chosen = subjectsFor(payerRows, grants);
  const listed = await listSubjects(chosen.subjects, range, deps);

  const jobs = new Map<string, JobEvents>();
  for (const event of listed.events) {
    const jobId = text(event.data, "job_id");
    const said = attributes(event);
    if (!jobId || !allowed(grants, text(said, "client_id"), text(said, "external_user_id"))) continue;
    const job = jobs.get(jobId) ?? { costs: [] };
    if (event.type === JOB_DELIVERED_EVENT_TYPE) job.delivered = event;
    else if (event.type === JOB_COST_EVENT_TYPE) job.costs.push(event);
    else continue;
    jobs.set(jobId, job);
  }

  const appNames = await deps.appNames([...jobs.values()].map((job) => text(attributes(job.delivered ?? job.costs[0]), "client_id")));
  return {
    rows: [...jobs].map(([jobId, job]) => jobRow(jobId, job, appNames)),
    configured: true,
    complete: chosen.complete && listed.complete,
  };
}

const PAYER_GROUPS = ["client_id", "external_user_id", "subject"];

/** One ISO form for every source, so rows from both sort together. */
function isoTime(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function hostedClient() {
  // Tests inject their events; a test never reaches a network OpenMeter unless it asks to.
  if (process.env.NODE_ENV === "test" && !openMeterUsesLiveNetworkInTests()) return null;
  return getHostedOpenMeterClient();
}

export const defaultJobRequestDeps: JobRequestDeps = {
  async payerRows(range) {
    const client = hostedClient();
    if (!client) return null;
    const query = { from: new Date(range.from), to: new Date(range.to), windowSize: "MONTH", groupBy: PAYER_GROUPS };
    // Refused and failed jobs have cost events only, so payers come from both meters.
    const [deliveries, costs] = await Promise.all(
      [LIVEPEER_JOB_DELIVERIES_METER, LIVEPEER_JOB_WHOLESALE_USD_METER].map(
        async (meter) => (await client.meters.query(meter, query as never)).data ?? [],
      ),
    );
    return [...deliveries, ...costs.map((row) => ({ ...row, value: 0 }))] as JobPayerRow[];
  },
  async eventsPage(subject, range, cursor) {
    const client = hostedClient();
    if (!client) return { events: [], nextCursor: null };
    const listed = (await client.events.listV2({
      limit: EVENTS_PAGE_SIZE,
      filter: JSON.stringify({
        type: { in: [JOB_DELIVERED_EVENT_TYPE, JOB_COST_EVENT_TYPE] },
        subject: { eq: subject },
        time: { gte: range.from, lte: range.to },
      }),
      ...(cursor ? { cursor } : {}),
    } as never)) as { items?: unknown; nextCursor?: string | null } | null;
    const events = coerceIngestedEvents(listed?.items ?? listed).map(({ event }) => ({
      id: event.id,
      type: event.type,
      subject: event.subject,
      time: isoTime(event.time),
      data: event.data,
    }));
    return { events, nextCursor: listed?.nextCursor ?? null };
  },
  appNames: loadAppNames,
  viewerIdentities: resolveViewerUsageSubjects,
  async platformClientIds() {
    const rows = await db
      .select({ clientId: oidcClients.clientId })
      .from(developerApps)
      .innerJoin(oidcClients, eq(developerApps.oidcClientId, oidcClients.id));
    return new Set(rows.map((row) => row.clientId));
  },
};
