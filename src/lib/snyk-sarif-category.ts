/**
 * Snyk writes `run.automationDetails.id` as
 * `Snyk/Open Source/<project>/<optional project index>/<UTC timestamp>`.
 *
 * `github/codeql-action/upload-sarif` keeps an id that is already set, so the
 * workflow `category` input never replaces it. GitHub uses the id with the
 * trailing timestamp removed as the code-scanning category. Snyk CLI 1.1309
 * inserted a numeric project index (`/0/`, `/1/`) in front of that timestamp,
 * which moved new uploads from `Snyk/Open Source/pymthouse` to
 * `Snyk/Open Source/pymthouse/0`. Alerts opened under the old category,
 * including the patched zod and sharp findings, never receive another
 * analysis and stay open.
 *
 * Drop the timestamp and that index. GitHub treats the segment after the last
 * slash as a run id and everything before it as the category, so the stable
 * id keeps a trailing slash: `Snyk/Open Source/pymthouse/`.
 */

const RUN_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export type SnykSarifLog = {
  runs?: Array<{
    automationDetails?: {
      id?: string;
    };
  }>;
};

export function stableSnykAutomationId(id: string): string {
  const parts = id.split("/");
  const last = parts[parts.length - 1];
  if (last === undefined || !RUN_TIMESTAMP.test(last)) return id;
  parts.pop();
  const projectIndex = parts[parts.length - 1];
  if (projectIndex !== undefined && /^\d+$/.test(projectIndex)) {
    parts.pop();
  }
  return `${parts.join("/")}/`;
}

export function stabilizeSnykSarifLog<T extends SnykSarifLog>(log: T): T {
  for (const run of log.runs ?? []) {
    const id = run.automationDetails?.id;
    if (!id) continue;
    run.automationDetails = {
      ...run.automationDetails,
      id: stableSnykAutomationId(id),
    };
  }
  return log;
}
