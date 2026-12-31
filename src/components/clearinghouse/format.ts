/** How the clearinghouse views write a time and an amount. No server imports. */
import { formatBillingUtcDate } from "@/lib/billing-format";
import { formatUsdMicrosDisplay } from "@/lib/format-usd-micros";

/** A day in UTC, e.g. `Dec 30, 2026`: the views are read by people in different time zones. */
export function formatUtcDay(at: Date): string {
  return formatBillingUtcDate(at.toISOString(), { year: "numeric" });
}

/** An amount the provider may not have given: unknown is a dash, never $0.00. */
export function formatKnownUsdMicros(micros: string | null): string {
  return micros === null ? "—" : formatUsdMicrosDisplay(micros);
}
