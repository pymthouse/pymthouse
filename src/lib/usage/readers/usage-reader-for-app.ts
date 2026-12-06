/**
 * The one place an app's usage reads are routed by its balance authority: an `m4` app's from its
 * job-event meters, any other app's (and an unknown app's, as before) from signed-ticket meters.
 */
import { loadAppBalanceBinding, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { jobEventUsageReader } from "@/lib/usage/readers/job-event-usage-reader";
import { signedTicketUsageReader } from "@/lib/usage/readers/signed-ticket-usage-reader";
import type { UsageReader } from "@/lib/usage/readers/usage-reader";

export type UsageReaderDeps = {
  loadBinding: (appOrClientId: string) => Promise<AppBalanceBinding | null>;
  jobEvents: UsageReader;
  signedTickets: UsageReader;
};

export const defaultUsageReaderDeps: UsageReaderDeps = {
  loadBinding: loadAppBalanceBinding,
  jobEvents: jobEventUsageReader(),
  signedTickets: signedTicketUsageReader,
};

export async function usageReaderForApp(
  appOrClientId: string,
  deps: UsageReaderDeps = defaultUsageReaderDeps,
): Promise<UsageReader> {
  const binding = await deps.loadBinding(appOrClientId);
  return binding?.authority === "m4" ? deps.jobEvents : deps.signedTickets;
}
