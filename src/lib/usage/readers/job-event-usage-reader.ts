/**
 * Usage of an M4 app, from the job-event meters its work engine writes (`job-usage-cells.ts`):
 * requests are delivered jobs, spend is wholesale USD, and rows also carry tokens and run time.
 * Jobs have no manifest, so `groupBy=manifest` is refused. Its request log is one row per job
 * (`job-request-rows.ts`).
 */
import { assembleAppUsageResponse } from "@/lib/usage/build-app-usage-response";
import {
  jobDashboardUsage,
  jobIdentityTotals,
  jobUsageByAppModel,
  jobUsageByDayAppModel,
  jobUsageByUser,
} from "@/lib/usage/job-events/job-usage-cells";
import {
  collectJobRequestRows,
  defaultJobRequestDeps,
  type JobRequestDeps,
} from "@/lib/usage/job-events/job-request-rows";
import { defaultJobUsageDeps, queryJobUsageCells, type JobUsageDeps } from "@/lib/usage/job-events/query-job-usage";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

export function jobEventUsageReader(
  deps: JobUsageDeps = defaultJobUsageDeps,
  requestDeps: JobRequestDeps = defaultJobRequestDeps,
): UsageReader {
  return {
    async appUsage(query) {
      if (query.groupBy === "manifest") return { kind: "unsupported_group_by", groupBy: query.groupBy };
      const cells = await queryJobUsageCells(
        { appId: query.appId, startDate: query.startDate, endDate: query.endDate, externalUserId: query.filterUserId },
        deps,
      );
      if (cells === null) return { kind: "not_configured" };
      const body = await assembleAppUsageResponse(query, {
        source: "job_events",
        rows: jobUsageByUser(cells),
        pipelineRows: query.groupBy === "pipeline_model" ? jobUsageByAppModel(cells) : undefined,
        dailyPipelineRows: query.groupBy === "daily_pipeline" ? jobUsageByDayAppModel(cells) : undefined,
      });
      return { kind: "ok", body };
    },
    async identityTotals(range) {
      return jobIdentityTotals((await queryJobUsageCells(range, deps)) ?? []);
    },
    async dashboardUsage(range) {
      const cells = await queryJobUsageCells(range, deps);
      return cells === null ? null : jobDashboardUsage(cells);
    },
    requestRows: (scope, range) => collectJobRequestRows(scope, range, requestDeps),
  };
}
