/**
 * One request in a usage request log, whichever source recorded it: a signed ticket from the remote
 * signer (an OpenMeter app) or a job a work engine ran (an `m4` app). Client-safe: types only.
 */

/** What a job used, from its `livepeer.job.delivered` event. */
export type UsageRequestJobUsage = {
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
};

export type UsageRequestRow = {
  time: string;
  clientId: string;
  appName?: string;
  externalUserId: string;
  /** The gateway request id of a signed ticket, or the id of a job. */
  gatewayRequestId: string;
  pipeline: string;
  modelId: string;
  /** What the request cost, in USD micros; may carry a fraction ("0.932"). */
  networkFeeUsdMicros: string;
  feeWei?: string;
  pixels?: string;
  manifestId?: string;
  ethUsdPrice?: string;
  billableSecs?: number;
  /** Set for a job: what it used, when it was delivered. */
  jobUsage?: UsageRequestJobUsage;
  /** Set for a job that was never delivered: the engine's last word on it, such as `failed`. */
  jobState?: string;
  eventId: string;
};

/** One page of a request log. */
export type UsageRequestPage = {
  items: UsageRequestRow[];
  nextCursor: string | null;
  openMeterConfigured: boolean;
  /** False when a source stopped short, so the oldest requests in the range are missing. */
  complete: boolean;
};
