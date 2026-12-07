/** Usage of an OpenMeter app, from its signed-ticket meters and events: today's read path, unchanged. */
import {
  collectAdminSignedTicketRequestRows,
  collectDeveloperSignedTicketRequestRows,
  collectEndUserSignedTicketRequestRows,
} from "@/lib/openmeter/signed-ticket-events";
import { queryOpenMeterAppDashboardUsage, queryOpenMeterIdentityTotals } from "@/lib/openmeter/usage-read";
import { buildAppUsageResponse } from "@/lib/usage/build-app-usage-response";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

export const signedTicketUsageReader: UsageReader = {
  appUsage: async (query) => ({ kind: "ok", body: await buildAppUsageResponse(query) }),
  identityTotals: (range) => queryOpenMeterIdentityTotals({ clientId: range.appId, ...range }),
  dashboardUsage: (range) => queryOpenMeterAppDashboardUsage({ clientId: range.appId, ...range }),
  requestRows(scope, range) {
    switch (scope.kind) {
      case "developer":
        return collectDeveloperSignedTicketRequestRows({ ...scope, ...range });
      case "admin":
        return collectAdminSignedTicketRequestRows({ ...scope, ...range });
      case "end_user":
        return collectEndUserSignedTicketRequestRows({ ...scope, ...range });
    }
  },
};
