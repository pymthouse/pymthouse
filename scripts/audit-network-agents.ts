/**
 * Dry run: what a clean-up of network agents would change. Changes nothing, and has no option that would.
 *
 * Reports every network agent on the platform default app, its active keys and its remaining OpenMeter credit,
 * and counts the agents registered in a window, which are the ones a clean-up would disable.
 *
 * The database is read in a read-only transaction. Any HTTP request that is not a GET is refused.
 *
 * Usage:
 *   npx tsx scripts/audit-network-agents.ts
 *   npx tsx scripts/audit-network-agents.ts --registered-from 2026-01-01 --registered-to 2026-01-03
 *   npx tsx scripts/audit-network-agents.ts --json
 *
 * The window is in UTC and does not include its end. Included usage is the plan's full monthly amount, before
 * any use. Balances held in the clearinghouse are not read. Once the platform default app has moved there, agents
 * spend from it, and the report says that its credit figures do not cover them.
 *
 * Exits 1 when the credit figures are incomplete: an agent's credit could not be read, or the app has moved.
 */
import "./load-env-first";

import { closeDb } from "../src/db/index";
import {
  auditNetworkAgents,
  parseAuditWindow,
  readOnlyFetch,
  type AgentAudit,
  type AgentBilling,
} from "../src/lib/network-agent-audit";
import { getHostedAdminClient, isHostedAdminClientAvailable } from "../src/lib/openmeter/admin-client";
import { getHostedOpenMeterUrl } from "../src/lib/openmeter/constants";
import { findOpenMeterCustomerByKey } from "../src/lib/openmeter/customers";
import { getKonnectCreditBalance } from "../src/lib/openmeter/konnect-credits";
import { readUsageDiscountUsdMicrosFromPlanBody } from "../src/lib/openmeter/owner-allowance-plan";
import { shouldUseKonnectRoutes } from "../src/lib/openmeter/route-mode";
import {
  isOpenMeterSubscriptionActive,
  listOpenMeterSubscriptionsForCustomer,
} from "../src/lib/openmeter/subscription-read";
import { formatUsdMicrosForDisplay } from "../src/lib/billing/pay-per-use-threshold";

globalThis.fetch = readOnlyFetch(globalThis.fetch);

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : (process.argv[index + 1] ?? "");
}

async function readBilling(externalUserId: string): Promise<AgentBilling | null> {
  const client = getHostedAdminClient();
  const customer = await findOpenMeterCustomerByKey(client, externalUserId);
  if (!customer) return null;
  const active = (await listOpenMeterSubscriptionsForCustomer(client, customer.id)).filter((sub) =>
    isOpenMeterSubscriptionActive(sub.status),
  );
  let includedUsdMicros = 0n;
  for (const sub of active) {
    // Throws when the plan cannot be read, so its allowance is reported as unknown rather than zero.
    if (!sub.planId) throw new Error("subscription has no plan id");
    includedUsdMicros += BigInt(readUsageDiscountUsdMicrosFromPlanBody(await client.plans.get(sub.planId)) ?? "0");
  }
  const credits = await getKonnectCreditBalance({ customerId: customer.id });
  if (!credits) throw new Error("credit balance unavailable");
  return {
    planKeys: active.map((sub) => sub.planKey ?? "unknown"),
    includedUsdMicros,
    prepaidUsdMicros: credits.balanceUsdMicros,
  };
}

function printText({ rows, totals, creditInClearinghouse }: AgentAudit, hasWindow: boolean): void {
  const usd = (micros: bigint) => `$${formatUsdMicrosForDisplay(micros.toString())}`;
  for (const row of rows) {
    const billing =
      typeof row.billing === "string"
        ? `credit ${row.billing}`
        : `included ${usd(row.billing.includedUsdMicros)}, prepaid ${usd(row.billing.prepaidUsdMicros)} (${row.billing.planKeys.join(", ") || "no plan"})`;
    console.log(
      `${row.inWindow ? "*" : " "} ${row.createdAt}  ${row.externalUserId}  ${row.status}, ${row.activeKeys} active key(s), ${billing}`,
    );
  }
  console.log(`\nAgents:                  ${totals.agents}`);
  if (hasWindow) {
    console.log(`* would be disabled:     ${totals.agentsToDisable}`);
    console.log(`* keys would be revoked: ${totals.keysToRevoke}`);
  }
  console.log(`Agents with credit:      ${totals.agentsWithCredit}`);
  console.log(`Included usage:          ${usd(totals.includedUsdMicros)} a month`);
  console.log(`Prepaid credit:          ${usd(totals.prepaidUsdMicros)}`);
  if (totals.billingUnknown > 0) console.log(`Credit could not be read: ${totals.billingUnknown}`);
  if (creditInClearinghouse) {
    console.log("\nThe platform default app is on the clearinghouse. Agents spend from there, and that credit is NOT counted above.");
  }
  console.log("\nDry run: nothing was changed.");
}

async function main(): Promise<void> {
  const window = parseAuditWindow(option("--registered-from"), option("--registered-to"));
  if (
    !isHostedAdminClientAvailable() ||
    !shouldUseKonnectRoutes(getHostedOpenMeterUrl(), process.env.OPENMETER_API_KEY)
  ) {
    throw new Error("OPENMETER_URL and OPENMETER_API_KEY for Konnect are required to read credit");
  }
  const audit = await auditNetworkAgents({ window, readBilling });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(audit, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2));
  } else {
    printText(audit, window !== null);
  }
  if (audit.totals.billingUnknown > 0 || audit.creditInClearinghouse) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb({ timeout: 5 }));
