/**
 * The port every usage read goes through. An app's usage is read from the meters its money is spent
 * against: signed-ticket meters for an OpenMeter app, builder-core job-event meters for an M4 app
 * (`usageReaderForApp` makes that choice, once).
 */
import type { OpenMeterAppDashboardUsage, OpenMeterIdentityTotalsRow } from "@/lib/openmeter/usage-read";
import type { AppUsageQuery } from "@/lib/usage/build-app-usage-response";
import type { RequestLogRange, RequestLogScope, RequestRowsRead } from "@/lib/usage/request-log/request-scope";

export type AppUsageRead =
  | { kind: "ok"; body: Record<string, unknown> }
  /** The meters this app is read from are not configured. */
  | { kind: "not_configured" }
  /** The grouping does not exist in these meters (job events have no manifest). */
  | { kind: "unsupported_group_by"; groupBy: string };

export type IdentityTotalsRange = {
  appId: string;
  startDate: string;
  endDate: string;
  /** IANA timezone for the DAY last-active windows; omitted → UTC. */
  timeZone?: string | null;
};

export type DashboardUsageRange = {
  appId: string;
  startDate: string;
  endDate: string;
  /** Only this payer's usage (a viewer's personal usage); all payers when null. */
  externalUserId: string | null;
  /** IANA timezone for DAY windows; omitted → UTC. Never set on MONTH queries. */
  timeZone?: string | null;
};

export type UsageReader = {
  /** The usage API's body (`/apps/{id}/usage` and its end-user mounts). */
  appUsage(query: AppUsageQuery): Promise<AppUsageRead>;
  /** Per-payer totals for the identities page; empty when the meters are not configured. */
  identityTotals(range: IdentityTotalsRange): Promise<OpenMeterIdentityTotalsRow[]>;
  /** One app's usage dashboard rows over a cycle; null when the meters are not configured. */
  dashboardUsage(range: DashboardUsageRange): Promise<OpenMeterAppDashboardUsage | null>;
  /** Every request the scope allows in the range, for the request log (`listUsageRequests`). */
  requestRows(scope: RequestLogScope, range: RequestLogRange): Promise<RequestRowsRead>;
};
