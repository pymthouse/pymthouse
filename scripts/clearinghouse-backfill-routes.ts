/**
 * Register clearinghouse routes for an app's existing end users from a JSON
 * file, through the same service as PUT …/users/{id}/clearinghouse-route
 * (M4 verifies each actor holds its allocation). Dry run by default.
 *
 * File: [{ "externalUserId": "...", "livemode": true, "actorId": "...", "allocationId": "..." }, …]
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-backfill-routes.ts --client-id app_x --file routes.json
 *   npx tsx scripts/clearinghouse-backfill-routes.ts --client-id app_x --file routes.json --apply
 */
import "./load-env-first";
import { readFileSync } from "node:fs";

import { closeDb } from "../src/db/index";
import { loadAppBalanceBinding } from "../src/lib/clearinghouse/authority";
import { PaymentRouteError, registerEndUserRoute } from "../src/lib/clearinghouse/payment-routes";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

type Entry = { externalUserId: string; livemode: boolean; actorId: string; allocationId: string };

function parseArgs(argv: string[]) {
  let clientId = "";
  let file = "";
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") apply = true;
    else if (token === "--client-id") clientId = takeArgValue(argv, i++, token);
    else if (token === "--file") file = takeArgValue(argv, i++, token);
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (!clientId || !file) throw new Error("--client-id and --file are required");
  return { clientId, file, apply };
}

function readEntries(file: string): Entry[] {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("The file must hold a JSON array");
  return parsed.map((value, index) => {
    const e = value as Partial<Entry>;
    if (
      typeof e?.externalUserId !== "string" ||
      typeof e.livemode !== "boolean" ||
      typeof e.actorId !== "string" ||
      typeof e.allocationId !== "string"
    ) {
      throw new TypeError(`Entry ${index} needs externalUserId, livemode, actorId and allocationId`);
    }
    return e as Entry;
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const binding = await loadAppBalanceBinding(args.clientId);
  if (!binding) throw new Error(`App not found: ${args.clientId}`);
  if (!binding.m4Tenants.live && !binding.m4Tenants.sandbox) {
    throw new Error("Bind the app's Stripe planes to M4 tenants first (clearinghouse-bind-app-tenant.ts)");
  }
  const entries = readEntries(args.file);
  console.log(
    `${entries.length} routes for app ${binding.appId} (live tenant ${binding.m4Tenants.live ?? "unbound"}, sandbox tenant ${binding.m4Tenants.sandbox ?? "unbound"})`,
  );
  if (!args.apply) {
    console.log("Dry run; pass --apply to register.");
    return;
  }
  let failed = 0;
  for (const entry of entries) {
    try {
      const { openMeterStamp } = await registerEndUserRoute({
        app: binding.appId,
        publicClientId: args.clientId,
        externalUserId: entry.externalUserId,
        livemode: entry.livemode,
        actorId: entry.actorId,
        allocationId: entry.allocationId,
      });
      console.log("registered", entry.externalUserId, entry.livemode ? "live" : "sbx", `openmeter:${openMeterStamp}`);
    } catch (err) {
      failed += 1;
      const detail = err instanceof PaymentRouteError ? `${err.code}: ${err.message}` : String(err);
      console.error("failed", entry.externalUserId, detail);
    }
  }
  console.log(`done: ${entries.length - failed} registered, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
