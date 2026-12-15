/**
 * An M4 app's usage from builder-core job-event meters (`job-event-meters.ts`), read per day and per
 * payer, job app and model ("cells"), then rolled up into the rows the usage API and the identities
 * page show. Pure: `query-job-usage.ts` does the reading.
 *
 * - A delivered job is one request (`livepeer_job_deliveries`).
 * - Spend is the job's wholesale USD (`livepeer_job_wholesale_usd`), summed exactly at 18 places and
 *   rounded half-up to micros once per row shown.
 * - Token meters skip jobs that report no tokens, so a payer with only timed jobs has none: 0.
 */
import type { MeterQueryRow } from "@openmeter/sdk";

import { decimalToUnits, unitsToMicrosHalfUp } from "@/lib/clearinghouse/money";
import {
  LIVEPEER_JOB_DELIVERED_MS_METER,
  LIVEPEER_JOB_DELIVERIES_METER,
  LIVEPEER_JOB_INPUT_TOKENS_METER,
  LIVEPEER_JOB_OUTPUT_TOKENS_METER,
  LIVEPEER_JOB_WHOLESALE_USD_METER,
} from "@/lib/openmeter/job-event-meters";
import {
  dateKeyFromMeterWindow,
  meterRowValueToNumber,
  millisToSecsString,
  type JobUsageMeasures,
  type OpenMeterAppDashboardUsage,
  type OpenMeterDailyPipelineRow,
  type OpenMeterDailyUserRow,
  type OpenMeterIdentityTotalsRow,
  type OpenMeterPipelineModelRow,
  type OpenMeterUsageRow,
  type OpenMeterUserPipelineModelRow,
} from "@/lib/openmeter/usage-read";

/** The meters a job usage read queries, all grouped by `JOB_USAGE_DIMENSIONS`. */
export const JOB_USAGE_METERS = [
  LIVEPEER_JOB_DELIVERIES_METER,
  LIVEPEER_JOB_DELIVERED_MS_METER,
  LIVEPEER_JOB_WHOLESALE_USD_METER,
  LIVEPEER_JOB_INPUT_TOKENS_METER,
  LIVEPEER_JOB_OUTPUT_TOKENS_METER,
] as const;

export type JobUsageMeter = (typeof JOB_USAGE_METERS)[number];

/** `client_id` stays in every group so rows of another app are dropped here, whatever the backend filters. */
export const JOB_USAGE_DIMENSIONS = ["client_id", "external_user_id", "app", "model"] as const;

/** Wholesale USD is kept in units of 10^-18 USD, the places the clearinghouse writes. */
const USD_PLACES = 18;

/** One day of one payer's jobs of one app and model. */
export type JobUsageCell = {
  externalUserId: string;
  app: string;
  model: string;
  /** Local day (YYYY-MM-DD) of the meter window, in the read's timezone. */
  date: string;
  deliveries: number;
  wholesaleUsdUnits: bigint;
  measures: JobUsageMeasures;
};

/** Each meter's rows; a meter left out has none. */
export type JobMeterRows = Partial<Record<JobUsageMeter, readonly MeterQueryRow[]>>;

function dimension(row: MeterQueryRow, key: string): string {
  const value = (row.groupBy as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/** A meter value as exact USD units: Konnect sends a decimal string, an SDK may have made it a number. */
function usdUnits(value: unknown): bigint {
  const text = typeof value === "number" && Number.isFinite(value) ? value.toFixed(USD_PLACES) : value;
  return typeof text === "string" ? (decimalToUnits(text.trim(), USD_PLACES, "floor") ?? 0n) : 0n;
}

function emptyCell(key: Omit<JobUsageCell, "deliveries" | "wholesaleUsdUnits" | "measures">): JobUsageCell {
  return { ...key, deliveries: 0, wholesaleUsdUnits: 0n, measures: { inputTokens: 0, outputTokens: 0, deliveredMs: 0 } };
}

function addMeterValue(cell: JobUsageCell, meter: JobUsageMeter, value: unknown): void {
  switch (meter) {
    case LIVEPEER_JOB_DELIVERIES_METER:
      cell.deliveries += meterRowValueToNumber(value);
      return;
    case LIVEPEER_JOB_WHOLESALE_USD_METER:
      cell.wholesaleUsdUnits += usdUnits(value);
      return;
    case LIVEPEER_JOB_DELIVERED_MS_METER:
      cell.measures.deliveredMs += meterRowValueToNumber(value);
      return;
    case LIVEPEER_JOB_INPUT_TOKENS_METER:
      cell.measures.inputTokens += meterRowValueToNumber(value);
      return;
    case LIVEPEER_JOB_OUTPUT_TOKENS_METER:
      cell.measures.outputTokens += meterRowValueToNumber(value);
  }
}

/**
 * Day-windowed rows of the job meters joined into cells for one app (`clientId`, the public `app_…`
 * id), optionally one payer. Rows of another app, with no payer, or with no window are dropped.
 */
export function jobUsageCells(input: {
  clientId: string;
  externalUserId?: string | null;
  rows: JobMeterRows;
  /** IANA timezone for the day key; omitted → UTC. */
  timeZone?: string | null;
}): JobUsageCell[] {
  const payer = input.externalUserId?.trim() || null;
  const timeZone = input.timeZone ?? "UTC";
  const cells = new Map<string, JobUsageCell>();
  for (const meter of JOB_USAGE_METERS) {
    for (const row of input.rows[meter] ?? []) {
      const externalUserId = dimension(row, "external_user_id");
      const date = dateKeyFromMeterWindow(row, timeZone);
      if (dimension(row, "client_id") !== input.clientId || !externalUserId || !date) continue;
      if (payer !== null && externalUserId !== payer) continue;
      const key = { externalUserId, app: dimension(row, "app"), model: dimension(row, "model"), date };
      const id = JSON.stringify(key);
      const cell = cells.get(id) ?? emptyCell(key);
      cells.set(id, cell);
      addMeterValue(cell, meter, row.value);
    }
  }
  return [...cells.values()];
}

/** Cells summed by `keyOf`, in first-seen order. */
function rollUp<K extends object>(cells: readonly JobUsageCell[], keyOf: (cell: JobUsageCell) => K) {
  const groups = new Map<string, { key: K; cell: JobUsageCell }>();
  for (const cell of cells) {
    const key = keyOf(cell);
    const id = JSON.stringify(key);
    const group = groups.get(id) ?? { key, cell: emptyCell({ externalUserId: "", app: "", model: "", date: "" }) };
    groups.set(id, group);
    group.cell.deliveries += cell.deliveries;
    group.cell.wholesaleUsdUnits += cell.wholesaleUsdUnits;
    group.cell.measures.inputTokens += cell.measures.inputTokens;
    group.cell.measures.outputTokens += cell.measures.outputTokens;
    group.cell.measures.deliveredMs += cell.measures.deliveredMs;
    if (cell.date > group.cell.date) group.cell.date = cell.date;
  }
  return [...groups.values()];
}

function usage(cell: JobUsageCell) {
  return {
    requestCount: cell.deliveries,
    networkFeeUsdMicros: unitsToMicrosHalfUp(cell.wholesaleUsdUnits, USD_PLACES).toString(),
    measures: { ...cell.measures },
  };
}

/** One row per payer: the usage API's totals and `groupBy=user`. */
export function jobUsageByUser(cells: readonly JobUsageCell[]): OpenMeterUsageRow[] {
  return rollUp(cells, (c) => ({ externalUserId: c.externalUserId })).map(({ key, cell }) => ({
    ...key,
    ...usage(cell),
  }));
}

/** One row per job app and model: `groupBy=pipeline_model`, the job's app standing for the pipeline. */
export function jobUsageByAppModel(cells: readonly JobUsageCell[]): OpenMeterPipelineModelRow[] {
  return rollUp(cells, (c) => ({ pipeline: c.app, modelId: c.model })).map(({ key, cell }) => ({
    ...key,
    ...usage(cell),
  }));
}

/** One row per day, job app and model: `groupBy=daily_pipeline`. */
export function jobUsageByDayAppModel(cells: readonly JobUsageCell[]): OpenMeterDailyPipelineRow[] {
  return rollUp(cells, (c) => ({ pipeline: c.app, modelId: c.model, date: c.date })).map(({ key, cell }) => ({
    ...key,
    ...usage(cell),
  }));
}

/** Per-payer totals for the identities page: run time stands for billable seconds. */
export function jobIdentityTotals(cells: readonly JobUsageCell[]): OpenMeterIdentityTotalsRow[] {
  const active = cells.filter((cell) => cell.deliveries > 0);
  const lastActive = new Map(
    rollUp(active, (c) => ({ externalUserId: c.externalUserId })).map(({ key, cell }) => [key.externalUserId, cell.date]),
  );
  return rollUp(cells, (c) => ({ externalUserId: c.externalUserId })).map(({ key, cell }) => ({
    externalUserId: key.externalUserId,
    requestCount: cell.deliveries,
    networkFeeUsdMicros: unitsToMicrosHalfUp(cell.wholesaleUsdUnits, USD_PLACES).toString(),
    billableSecs: millisToSecsString(BigInt(Math.round(cell.measures.deliveredMs))),
    lastActiveDate: lastActive.get(key.externalUserId) ?? null,
  }));
}

/** The usage dashboard's view of one app: the same rows signed-ticket meters give it, from job cells. */
export function jobDashboardUsage(cells: readonly JobUsageCell[]): OpenMeterAppDashboardUsage {
  const byUserPipelineModel: OpenMeterUserPipelineModelRow[] = rollUp(cells, (c) => ({
    externalUserId: c.externalUserId,
    pipeline: c.app,
    modelId: c.model,
  })).map(({ key, cell }) => ({ ...key, ...usage(cell) }));
  const byDailyUser: OpenMeterDailyUserRow[] = rollUp(cells, (c) => ({
    externalUserId: c.externalUserId,
    date: c.date,
  })).map(({ key, cell }) => ({ ...key, ...usage(cell) }));
  const requestsByDay = new Map(
    rollUp(cells, (c) => ({ date: c.date })).map(({ key, cell }) => [key.date, cell.deliveries]),
  );
  return {
    byUser: jobUsageByUser(cells),
    byPipelineModel: jobUsageByAppModel(cells),
    byUserPipelineModel,
    byDailyPipeline: jobUsageByDayAppModel(cells),
    byDailyUser,
    requestsByDay,
  };
}
