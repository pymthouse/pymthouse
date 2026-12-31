/**
 * OpenMeter meters for builder-core job events: what a work engine sends when `LPB_USAGE_EVENTS_URL`
 * points at OpenMeter (builder-core docs/contracts/engine.md#job-events).
 *
 * - `livepeer.job.delivered`, once per job that succeeded, with the job's measured usage under `$.usage`
 *   when it was reported by then: `input_tokens` and `output_tokens`. The engine meters them for a
 *   token-priced job (D88, the worker's V2 routes). The inference gateway reports what it measured for
 *   a job on its own routes (V1), which is priced by the second: there the counts describe the job
 *   and its cost event bills it. The `app` dimension tells the two apart.
 * - `livepeer.job.cost`, when the job's cost is observed, then once per correction with only the
 *   difference, so a SUM over a job's cost events is its cost.
 *
 * The caller's kept token claims sit under `$.attributes` (`LPB_JWT_ATTRIBUTE_CLAIMS`), and the event
 * subject is the payer (`LPB_USAGE_EVENTS_SUBJECT_ATTRIBUTE=billing_subject`). Money is a decimal string;
 * a fee with no USD price is left out of the event, so a USD SUM skips it.
 *
 * One source for the Konnect catalog (`konnect-catalog.ts`), the self-hosted list (`entitlements.ts`) and,
 * checked by `job-event-meters.test.ts`, the two self-hosted config files under `docker/openmeter/`.
 */

export const JOB_DELIVERED_EVENT_TYPE = "livepeer.job.delivered";
export const JOB_COST_EVENT_TYPE = "livepeer.job.cost";

export const LIVEPEER_JOB_DELIVERIES_METER = "livepeer_job_deliveries";
export const LIVEPEER_JOB_DELIVERED_MS_METER = "livepeer_job_delivered_ms";
export const LIVEPEER_JOB_WHOLESALE_USD_METER = "livepeer_job_wholesale_usd";
export const LIVEPEER_JOB_NETWORK_ETH_METER = "livepeer_job_network_eth";
export const LIVEPEER_JOB_INPUT_TOKENS_METER = "livepeer_job_input_tokens";
export const LIVEPEER_JOB_OUTPUT_TOKENS_METER = "livepeer_job_output_tokens";

export type JobEventMeter = {
  slug: string;
  name: string;
  description: string;
  eventType: string;
  aggregation: "SUM" | "COUNT";
  valueProperty?: string;
  groupBy: Record<string, string>;
};

const CALLER = {
  client_id: "$.attributes.client_id",
  external_user_id: "$.attributes.external_user_id",
};

export const JOB_EVENT_METERS: readonly JobEventMeter[] = [
  {
    slug: LIVEPEER_JOB_DELIVERIES_METER,
    name: "Livepeer job deliveries",
    description: "Jobs a builder-core work engine delivered",
    eventType: JOB_DELIVERED_EVENT_TYPE,
    aggregation: "COUNT",
    groupBy: { ...CALLER, tenant_id: "$.tenant_id", app: "$.app", model: "$.model" },
  },
  {
    slug: LIVEPEER_JOB_DELIVERED_MS_METER,
    name: "Livepeer job delivered time (ms)",
    description: "Milliseconds from a delivered job's start to its end",
    eventType: JOB_DELIVERED_EVENT_TYPE,
    aggregation: "SUM",
    valueProperty: "$.duration_ms",
    groupBy: { ...CALLER, app: "$.app", model: "$.model" },
  },
  {
    slug: LIVEPEER_JOB_WHOLESALE_USD_METER,
    name: "Livepeer job wholesale (USD)",
    description: "Wholesale USD of a job's delivered attempts (billable), corrections included",
    eventType: JOB_COST_EVENT_TYPE,
    aggregation: "SUM",
    valueProperty: "$.billable.fee_usd",
    groupBy: { ...CALLER, app: "$.app", model: "$.model" },
  },
  {
    slug: LIVEPEER_JOB_NETWORK_ETH_METER,
    name: "Livepeer job network cost (ETH)",
    description: "ETH every attempt of a job cost its allocation, corrections included",
    eventType: JOB_COST_EVENT_TYPE,
    aggregation: "SUM",
    valueProperty: "$.fees.fee_eth",
    groupBy: { ...CALLER, app: "$.app" },
  },
  {
    slug: LIVEPEER_JOB_INPUT_TOKENS_METER,
    name: "Livepeer job input tokens",
    description: "Input tokens a delivered token-priced job was metered for; a job without them is skipped",
    eventType: JOB_DELIVERED_EVENT_TYPE,
    aggregation: "SUM",
    valueProperty: "$.usage.input_tokens",
    groupBy: { ...CALLER, app: "$.app", model: "$.model" },
  },
  {
    slug: LIVEPEER_JOB_OUTPUT_TOKENS_METER,
    name: "Livepeer job output tokens",
    description: "Output tokens a delivered token-priced job was metered for; a job without them is skipped",
    eventType: JOB_DELIVERED_EVENT_TYPE,
    aggregation: "SUM",
    valueProperty: "$.usage.output_tokens",
    groupBy: { ...CALLER, app: "$.app", model: "$.model" },
  },
];

/** A job event meter as the self-hosted OpenMeter config and `OPENMETER_METER_DEFINITIONS` write it. */
export function toSelfHostedMeter(meter: JobEventMeter) {
  return {
    slug: meter.slug,
    description: meter.description,
    eventType: meter.eventType,
    aggregation: meter.aggregation,
    ...(meter.valueProperty ? { valueProperty: meter.valueProperty } : {}),
    groupBy: { ...meter.groupBy },
  };
}

/** A job event meter as the Konnect catalog's `/meters` takes it. */
export function toKonnectMeter(meter: JobEventMeter) {
  return {
    key: meter.slug,
    name: meter.name,
    description: meter.description,
    event_type: meter.eventType,
    aggregation: meter.aggregation === "SUM" ? ("sum" as const) : ("count" as const),
    ...(meter.valueProperty ? { value_property: meter.valueProperty } : {}),
    dimensions: { ...meter.groupBy },
  };
}
