/**
 * Dev mode only (mounted into the Builder container by e2e/compose.dev.yaml).
 *
 * Re-reads the app's active Connected Account from Stripe and persists its readiness flags through
 * PymtHouse's own `syncMerchantConnectStatus`, the path the dashboard's status refresh and the
 * `account.updated` webhook take, instead of writing the flags directly.
 *
 *   npx tsx scripts/e2e-dev-connect-sync.ts <developer_apps.id>
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import { getAppBillingConfig } from "../src/lib/openmeter/billing-profiles";
import { isMerchantConnectPaymentsReady, syncMerchantConnectStatus } from "../src/lib/stripe/merchant-connect";

async function main() {
  const appId = process.argv[2]?.trim();
  if (!appId) throw new Error("usage: e2e-dev-connect-sync.ts <app id>");
  await syncMerchantConnectStatus(appId);
  const config = await getAppBillingConfig(appId);
  const summary = {
    account: config?.stripeConnectedAccountId ?? null,
    livemode: config?.stripeLivemode ?? null,
    chargesEnabled: config?.stripeChargesEnabled ?? false,
    detailsSubmitted: config?.stripeDetailsSubmitted ?? false,
    ready: isMerchantConnectPaymentsReady(config),
  };
  console.log(JSON.stringify(summary));
  if (!summary.ready) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
