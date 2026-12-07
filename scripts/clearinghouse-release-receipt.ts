/**
 * Release a parked prepaid receipt (needs_operator or held) back to retry_due
 * and publish its receipt.advance command, so the worker replays it with the
 * same operation refs. Needs SETTLEMENT_COMMAND_URL and SETTLEMENT_COMMAND_SECRET.
 * Dry run by default; completed receipts are refused.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-release-receipt.ts --receipt live:acct_123:pi_456 --operator alice --reason "M4 upgraded" [--apply]
 *   npx tsx scripts/clearinghouse-release-receipt.ts --pi pi_456 --plane sbx --account platform --operator alice --reason "owner verified" --apply
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import { drizzleReceiptStore } from "../src/lib/clearinghouse/receipts";
import {
  formatReceiptId,
  parseReceiptId,
  ReceiptReleaseError,
  releaseReceipt,
} from "../src/lib/clearinghouse/release-receipt";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

function parseArgs(argv: string[]) {
  const values: Record<string, string> = {};
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") apply = true;
    else if (["--receipt", "--pi", "--plane", "--account", "--operator", "--reason"].includes(token)) {
      values[token.slice(2)] = takeArgValue(argv, i++, token);
    } else throw new Error(`Unknown argument: ${token}`);
  }
  const id = values.receipt ?? `${values.plane ?? ""}:${values.account ?? ""}:${values.pi ?? ""}`;
  if (!values.operator || !values.reason) throw new Error("--operator and --reason are required");
  return { key: parseReceiptId(id), operator: values.operator, reason: values.reason, apply };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const receipt = await drizzleReceiptStore.get(args.key);
  if (!receipt) throw new Error(`No receipt ${formatReceiptId(args.key)}`);
  console.log("current:", {
    id: formatReceiptId(receipt),
    state: receipt.state,
    purpose: receipt.purpose,
    tenantId: receipt.tenantId,
    amountUsdMicros: receipt.amountUsdMicros.toString(),
    attempts: receipt.attempts,
    lastError: receipt.lastError,
  });
  if (!args.apply) {
    console.log("Dry run; pass --apply to release.");
    return;
  }
  const released = await releaseReceipt(args.key, { operator: args.operator, reason: args.reason });
  console.log("released:", { state: released.state, nextAttemptAt: released.nextAttemptAt, lastError: released.lastError });
}

function describeError(err: unknown): unknown {
  if (err instanceof ReceiptReleaseError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : err;
}

main()
  .catch((err) => {
    console.error(describeError(err));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
