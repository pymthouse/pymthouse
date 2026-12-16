/**
 * Backfill Connect supplier identity onto merchant profiles + OM profiles.
 *
 *   npx tsx scripts/openmeter-backfill-connect-suppliers.ts --dry-run
 *   npx tsx scripts/openmeter-backfill-connect-suppliers.ts --apply
 */
import "./load-env-first";
import { closeDb, db } from "../src/db/index";
import { merchantProfiles } from "../src/db/schema";
import { syncSupplierFromStripe } from "../src/lib/openmeter/supplier-sync";

async function main() {
  const apply = process.argv.includes("--apply");
  const dryRun = !apply;

  const profiles = await db
    .select({
      accountId: merchantProfiles.stripeConnectedAccountId,
      livemode: merchantProfiles.livemode,
      ownerId: merchantProfiles.ownerUserId,
    })
    .from(merchantProfiles);

  console.log(
    `${dryRun ? "DRY-RUN" : "APPLY"}: ${profiles.length} merchant profile(s)`,
  );

  let failures = 0;
  for (const { ownerId, ...account } of profiles) {
    if (!ownerId) continue;
    if (dryRun) {
      console.log(`would sync ${account.accountId}`);
      continue;
    }
    try {
      const status = await syncSupplierFromStripe(ownerId, account);
      console.log(`${account.accountId}: ${status}`);
    } catch (err) {
      failures += 1;
      console.error(
        `${account.accountId}: FAILED`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (failures > 0) {
    throw new Error(`supplier backfill failed for ${failures} profile(s)`);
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
