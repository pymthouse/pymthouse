/**
 * Bind a developer app to its M4 clearinghouse tenant (= grant id) and/or
 * switch where its prepaid balance lives. Admin-only; dry run by default.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --tenant <tenantId>
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --authority m4 --apply
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --authority openmeter --apply
 *
 * Switch to `m4` only after the tenant is bound and end-user routes are
 * registered (PUT …/clearinghouse-route or clearinghouse-backfill-routes.ts):
 * checkout refuses unrouted end users once the app is on M4.
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import {
  loadAppBalanceBinding,
  setAppBalanceBinding,
  type BalanceAuthority,
} from "../src/lib/clearinghouse/authority";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

type Args = { app?: string; tenant?: string; authority?: BalanceAuthority; apply: boolean };

function parseArgs(argv: string[]): Args {
  const args: Args = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") {
      args.apply = true;
    } else if (token === "--app") {
      args.app = takeArgValue(argv, i, token);
      i += 1;
    } else if (token === "--tenant") {
      args.tenant = takeArgValue(argv, i, token);
      i += 1;
    } else if (token === "--authority") {
      const value = takeArgValue(argv, i, token);
      if (value !== "m4" && value !== "openmeter") throw new Error("--authority must be m4 or openmeter");
      args.authority = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  if (!args.app) throw new Error("--app is required");
  if (args.tenant === undefined && args.authority === undefined) {
    throw new Error("Pass --tenant and/or --authority");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const current = await loadAppBalanceBinding(args.app!);
  if (!current) throw new Error(`App not found: ${args.app}`);
  console.log("current:", current);
  const planned = {
    m4TenantId: args.tenant ?? current.m4TenantId,
    authority: args.authority ?? current.authority,
  };
  if (planned.authority === "m4" && !planned.m4TenantId) {
    throw new Error("An app cannot use the m4 authority before it is bound to a tenant");
  }
  console.log("planned:", planned);
  if (!args.apply) {
    console.log("Dry run; pass --apply to write.");
    return;
  }
  const updated = await setAppBalanceBinding(current.appId, {
    ...(args.tenant !== undefined ? { m4TenantId: args.tenant } : {}),
    ...(args.authority !== undefined ? { authority: args.authority } : {}),
  });
  console.log("updated:", updated);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
