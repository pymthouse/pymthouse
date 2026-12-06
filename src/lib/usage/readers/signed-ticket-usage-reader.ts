/** Usage of an OpenMeter app, from its signed-ticket meters: today's read path, unchanged. */
import { queryOpenMeterIdentityTotals } from "@/lib/openmeter/usage-read";
import { buildAppUsageResponse } from "@/lib/usage/build-app-usage-response";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

export const signedTicketUsageReader: UsageReader = {
  appUsage: async (query) => ({ kind: "ok", body: await buildAppUsageResponse(query) }),
  identityTotals: (range) => queryOpenMeterIdentityTotals({ clientId: range.appId, ...range }),
};
