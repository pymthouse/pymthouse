/**
 * Move the platform default app and its builders off OpenMeter (src/lib/clearinghouse/builder-moves-run.ts):
 * the default app's plane, flip and enrolment, the promo it needs, then each builder's own apps and wallet.
 * Run the merchant apps' move (`clearinghouse-move-apps.ts`) first: a builder who owns a merchant app still
 * on OpenMeter waits for it. A dry run by default; it can be repeated at any time. `--admin` is the
 * PymtHouse admin user the steps are recorded and audited under. Exits 1 when anything needs a person.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-move-builders.ts --admin <userId> --plane live
 *   npx tsx scripts/clearinghouse-move-builders.ts --admin <userId> --plane live \
 *     --promo-usd 1100 --promo-key default-app-move --apply
 *   npx tsx scripts/clearinghouse-move-builders.ts --admin <userId> --plane live --payer <id> --apply
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import { appMigrationResultJson } from "../src/lib/billing/app-migration-http";
import { promoEntryJson } from "../src/lib/billing/platform-promo-http";
import { walletMigrationResultJson } from "../src/lib/billing/wallet-migration-http";
import {
  builderMovesNeedingAttention,
  defaultBuilderMovesRunDeps,
  runBuilderMoves,
  type BuilderAppOutcome,
  type DefaultAppStep,
} from "../src/lib/clearinghouse/builder-moves-run";
import { decimalUsdToMicros } from "../src/lib/clearinghouse/money";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

function planeArg(value: string): boolean {
  if (value === "live") return true;
  if (value === "sandbox") return false;
  throw new Error('--plane must be "live" or "sandbox"');
}

function promoArg(usd: string | null, key: string | null) {
  if (usd === null && key === null) return null;
  if (usd === null || key === null) throw new Error("--promo-usd and --promo-key go together");
  const amountUsdMicros = decimalUsdToMicros(usd, "floor");
  if (amountUsdMicros === null || amountUsdMicros <= 0n) throw new Error("--promo-usd must be a positive amount");
  return { amountUsdMicros, key };
}

function parseArgs(argv: string[]) {
  const payerIds: string[] = [];
  let admin: string | null = null;
  let plane: boolean | null = null;
  let promoUsd: string | null = null;
  let promoKey: string | null = null;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") apply = true;
    else if (token === "--admin") admin = takeArgValue(argv, i++, token);
    else if (token === "--plane") plane = planeArg(takeArgValue(argv, i++, token));
    else if (token === "--payer") payerIds.push(takeArgValue(argv, i++, token));
    else if (token === "--promo-usd") promoUsd = takeArgValue(argv, i++, token);
    else if (token === "--promo-key") promoKey = takeArgValue(argv, i++, token);
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (!admin || plane === null) throw new Error("--admin and --plane are required");
  return {
    adminId: admin,
    livemode: plane,
    apply,
    payerIds: payerIds.length > 0 ? payerIds : null,
    promo: promoArg(promoUsd, promoKey),
  };
}

function defaultAppJson(step: DefaultAppStep) {
  if (step.status !== "moved" || !step.promo) return step;
  const promo = step.promo.status === "funded" ? { funded: promoEntryJson(step.promo.entry) } : step.promo;
  return { ...step, promo };
}

function appJson(result: BuilderAppOutcome) {
  return result.status === "skipped" ? result : appMigrationResultJson(result);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = await runBuilderMoves(options, defaultBuilderMovesRunDeps);
  const out = {
    apply: options.apply,
    defaultApp: defaultAppJson(report.defaultApp),
    apps: report.apps.map(({ payerId, appId, result }) => ({ payerId, appId, ...appJson(result) })),
    wallets: report.wallets.map(({ payerId, result }) => ({ payerId, ...walletMigrationResultJson(result) })),
  };
  console.log(JSON.stringify(out, null, 2));
  if (!options.apply) console.log("Dry run; pass --apply to move.");
  const open = builderMovesNeedingAttention(report);
  if (open > 0) {
    console.error(`${open} entr${open === 1 ? "y needs" : "ies need"} a person; see above.`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
