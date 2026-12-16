/**
 * Backfill Connect supplier identity onto app_billing_config + OM profiles.
 *
 *   npx tsx scripts/openmeter-backfill-connect-suppliers.ts --dry-run
 *   npx tsx scripts/openmeter-backfill-connect-suppliers.ts --apply
 */
import "./load-env-first";
import { closeDb, db } from "../src/db/index";
import { appBillingConfig } from "../src/db/schema";
import { syncTenantSupplierFromConnect } from "../src/lib/openmeter/supplier-sync";
import { isNotNull } from "drizzle-orm";

async function main() {
  const apply = process.argv.includes("--apply");
  const dryRun = !apply;

  const rows = await db
    .select({
      clientId: appBillingConfig.clientId,
      accountId: appBillingConfig.stripeConnectedAccountId,
      livemode: appBillingConfig.stripeLivemode,
    })
    .from(appBillingConfig)
    .where(isNotNull(appBillingConfig.stripeConnectedAccountId));

  console.log(
    `${dryRun ? "DRY-RUN" : "APPLY"}: ${rows.length} app(s) with connected accounts`,
  );

  let failures = 0;
  for (const row of rows) {
    const accountId = row.accountId?.trim();
    if (!accountId) continue;
    if (dryRun) {
      console.log(`would sync ${row.clientId} ← ${accountId}`);
      continue;
    }
    try {
      const result = await syncTenantSupplierFromConnect({
        clientId: row.clientId,
        accountId,
        livemode: row.livemode,
      });
      console.log(
        `${row.clientId}: ${result.status} gaps=${result.gaps.join(",") || "none"}`,
      );
    } catch (err) {
      failures += 1;
      console.error(
        `${row.clientId}: FAILED`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (failures > 0) {
    throw new Error(`supplier backfill failed for ${failures} app(s)`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
