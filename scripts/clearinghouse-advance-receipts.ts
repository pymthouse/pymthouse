/**
 * Publish a receipt.advance command for prepaid receipts not yet settled (received, grant_applied or
 * retry_due), so the worker carries them on (docs/adr-money-events.md). Run it once when the worker first
 * starts on an environment, for receipts written before it, and to recover a receipt whose command was lost
 * (the DLQ, or a broker that lost its disk). A command is a nudge: publishing one for a receipt that already
 * has one does no harm. Dry run by default. Needs SETTLEMENT_COMMAND_URL and SETTLEMENT_COMMAND_SECRET.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-advance-receipts.ts --all
 *   npx tsx scripts/clearinghouse-advance-receipts.ts --receipt live:acct_123:pi_456 [--receipt …] --apply
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import { ACTIVE_RECEIPT_STATES, drizzleReceiptStore, type PrepaidReceipt } from "../src/lib/clearinghouse/receipts";
import { formatReceiptId, parseReceiptId } from "../src/lib/clearinghouse/release-receipt";
import { receiptAdvance } from "../src/lib/events/command";
import { publishCommands } from "../src/lib/events/publish";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

const ALL_LIMIT = 10_000;

function parseArgs(argv: string[]) {
  const receipts: string[] = [];
  let all = false;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") apply = true;
    else if (token === "--all") all = true;
    else if (token === "--receipt") receipts.push(takeArgValue(argv, i++, token));
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (all === receipts.length > 0) throw new Error("Pass either --all or one or more --receipt");
  return { all, keys: receipts.map(parseReceiptId), apply };
}

async function selected(args: ReturnType<typeof parseArgs>): Promise<PrepaidReceipt[]> {
  if (args.all) return drizzleReceiptStore.listActive(ALL_LIMIT);
  const found: PrepaidReceipt[] = [];
  for (const key of args.keys) {
    const receipt = await drizzleReceiptStore.get(key);
    if (!receipt) throw new Error(`No receipt ${formatReceiptId(key)}`);
    if (!ACTIVE_RECEIPT_STATES.includes(receipt.state)) {
      throw new Error(`Receipt ${formatReceiptId(key)} is ${receipt.state}; release a parked one with clearinghouse-release-receipt.ts`);
    }
    found.push(receipt);
  }
  return found;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const receipts = await selected(args);
  for (const receipt of receipts) {
    console.log(formatReceiptId(receipt), receipt.state, receipt.nextAttemptAt?.toISOString() ?? "-");
  }
  console.log(`${receipts.length} receipt(s) not settled.`);
  if (!args.apply) {
    console.log("Dry run; pass --apply to publish their commands.");
    return;
  }
  await publishCommands(receipts.map(receiptAdvance));
  console.log(`Published ${receipts.length} receipt.advance command(s).`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
