/**
 * Move apps off OpenMeter: each app named, then its users' balances, then a check of each user's credit
 * (src/lib/clearinghouse/app-moves-run.ts). A dry run by default; it can be repeated at any time, and
 * repeated without --apply after a move it lists credit that reached OpenMeter since (`lateCredit`).
 * `--admin` is the PymtHouse admin user the moves are recorded and audited under.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-move-apps.ts --app app_1 --app app_2 --admin <userId>
 *   npx tsx scripts/clearinghouse-move-apps.ts --app app_1 --admin <userId> --apply
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import { appMigrationResultJson } from "../src/lib/billing/app-migration-http";
import { appUserBalanceMigrationResultJson } from "../src/lib/billing/app-user-balance-migration-http";
import { defaultAppMovesRunDeps, runAppMoves } from "../src/lib/clearinghouse/app-moves-run";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

function parseArgs(argv: string[]) {
  const appIds: string[] = [];
  let admin: string | null = null;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") apply = true;
    else if (token === "--app") appIds.push(takeArgValue(argv, i++, token));
    else if (token === "--admin") admin = takeArgValue(argv, i++, token);
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (appIds.length === 0 || !admin) throw new Error("--app (one or more) and --admin are required");
  return { appIds, admin, apply };
}

async function main() {
  const { appIds, admin, apply } = parseArgs(process.argv.slice(2));
  const report = await runAppMoves({ appIds, apply }, defaultAppMovesRunDeps(admin));
  const out = {
    apply,
    apps: report.apps.map(({ appId, result }) => ({ appId, ...appMigrationResultJson(result) })),
    users: report.users.map(({ appId, externalUserId, result }) => ({
      appId,
      externalUserId,
      ...appUserBalanceMigrationResultJson(result),
    })),
    lateCredit: report.lateCredit.map((late) => ({
      ...late,
      frozenPaidUsdMicros: late.frozenPaidUsdMicros.toString(),
      paidUsdMicros: late.paidUsdMicros.toString(),
      pendingUsdMicros: late.pendingUsdMicros.toString(),
    })),
  };
  console.log(JSON.stringify(out, null, 2));
  if (!apply) console.log("Dry run; pass --apply to move.");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
