/**
 * Reads an app's job-event meters, day by day, from PymtHouse's hosted OpenMeter (Konnect), where the
 * platform worker sends its job events (`LPB_USAGE_EVENTS_URL`). An app's own OpenMeter config is for
 * its signed-ticket meters and is not used here.
 *
 * The events' subject is the payer's billing key, but the minted token's `external_user_id` rides along
 * as a dimension, so a payer is matched on that, exactly, in `jobUsageCells`.
 */
import type { MeterQueryRow } from "@openmeter/sdk";

import { getHostedOpenMeterClient } from "@/lib/openmeter/client";
import { openMeterUsesLiveNetworkInTests } from "@/lib/openmeter/constants";
import { resolveOpenMeterMeterClientId } from "@/lib/openmeter/meter-client-id";
import { buildMeterQuery } from "@/lib/openmeter/usage-read";
import {
  JOB_USAGE_DIMENSIONS,
  JOB_USAGE_METERS,
  jobUsageCells,
  type JobMeterRows,
  type JobUsageCell,
  type JobUsageMeter,
} from "@/lib/usage/job-events/job-usage-cells";

/** One meter query, returning its rows. */
export type JobMeterQuery = (meter: JobUsageMeter, query: Record<string, unknown>) => Promise<MeterQueryRow[]>;

export type JobUsageDeps = {
  meterQuery: () => JobMeterQuery | null;
  publicClientId: (appId: string) => Promise<string>;
};

export const defaultJobUsageDeps: JobUsageDeps = {
  meterQuery: () => {
    // Tests inject their meters; a test never reaches a network OpenMeter unless it asks to.
    if (process.env.NODE_ENV === "test" && !openMeterUsesLiveNetworkInTests()) return null;
    const client = getHostedOpenMeterClient();
    if (!client) return null;
    return async (meter, query) => (await client.meters.query(meter, query)).data ?? [];
  },
  publicClientId: resolveOpenMeterMeterClientId,
};

export type JobUsageRange = {
  appId: string;
  startDate?: string | null;
  endDate?: string | null;
  externalUserId?: string | null;
  /** IANA timezone for DAY windows; omitted → UTC. */
  timeZone?: string | null;
};

/** The app's job usage cells over the range, or null when no hosted OpenMeter is configured. */
export async function queryJobUsageCells(
  range: JobUsageRange,
  deps: JobUsageDeps = defaultJobUsageDeps,
): Promise<JobUsageCell[] | null> {
  const meterQuery = deps.meterQuery();
  if (!meterQuery) return null;
  const clientId = await deps.publicClientId(range.appId);
  const query = buildMeterQuery({
    clientId,
    startDate: range.startDate,
    endDate: range.endDate,
    windowSize: "DAY",
    groupBy: JOB_USAGE_DIMENSIONS,
    timeZone: range.timeZone,
  });
  const rows: JobMeterRows = {};
  await Promise.all(
    JOB_USAGE_METERS.map(async (meter) => {
      rows[meter] = await meterQuery(meter, query);
    }),
  );
  return jobUsageCells({ clientId, externalUserId: range.externalUserId, rows, timeZone: range.timeZone });
}
