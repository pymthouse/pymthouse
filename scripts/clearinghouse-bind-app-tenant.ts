/**
 * Bind the Stripe planes of a developer app to existing M4 clearinghouse tenants
 * (= grant ids) and/or switch where the app's prepaid balance lives. Each app has
 * its own tenant (docs/adr-app-tenants.md), so binding changes this app only, and
 * a tenant another app holds is refused. Each plane has its own tenant: a sandbox
 * payment never funds the live grant. Admin-only; dry run by default. Pass "none"
 * to unbind a plane.
 *
 * Binding is for adopting a tenant made elsewhere. An app with no tenant on a
 * plane gets one made the first time it needs one there.
 *
 * Usage:
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --live-tenant <id> --sandbox-tenant <id>
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --sandbox-tenant none --apply
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --authority m4 --apply
 *   npx tsx scripts/clearinghouse-bind-app-tenant.ts --app <appId|app_…> --authority openmeter --apply
 *
 * Switch to `m4` only after end-user routes are registered (PUT
 * …/clearinghouse-route or clearinghouse-backfill-routes.ts): checkout refuses
 * unrouted end users once the app is on M4.
 */
import "./load-env-first";
import { closeDb } from "../src/db/index";
import {
  loadAppBalanceBinding,
  setAppBalanceBinding,
  type BalanceAuthority,
} from "../src/lib/clearinghouse/authority";
import { takeArgValue } from "./lib/openmeter-konnect-migrate";

type Args = {
  app?: string;
  live?: string | null;
  sandbox?: string | null;
  authority?: BalanceAuthority;
  apply: boolean;
};

function tenantArg(value: string): string | null {
  return value === "none" ? null : value;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") {
      args.apply = true;
    } else if (token === "--app") {
      args.app = takeArgValue(argv, i++, token);
    } else if (token === "--live-tenant") {
      args.live = tenantArg(takeArgValue(argv, i++, token));
    } else if (token === "--sandbox-tenant") {
      args.sandbox = tenantArg(takeArgValue(argv, i++, token));
    } else if (token === "--authority") {
      const value = takeArgValue(argv, i++, token);
      if (value !== "m4" && value !== "openmeter") throw new Error("--authority must be m4 or openmeter");
      args.authority = value;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  if (!args.app) throw new Error("--app is required");
  if (args.live === undefined && args.sandbox === undefined && args.authority === undefined) {
    throw new Error("Pass --live-tenant, --sandbox-tenant and/or --authority");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const current = await loadAppBalanceBinding(args.app!);
  if (!current) throw new Error(`App not found: ${args.app}`);
  console.log("current:", current);
  const planned = {
    live: args.live === undefined ? current.m4Tenants.live : args.live,
    sandbox: args.sandbox === undefined ? current.m4Tenants.sandbox : args.sandbox,
    authority: args.authority ?? current.authority,
  };
  if (planned.live && planned.live === planned.sandbox) {
    throw new Error("Live and sandbox must fund different M4 tenants");
  }
  console.log("planned:", planned);
  if (!args.apply) {
    console.log("Dry run; pass --apply to write.");
    return;
  }
  const updated = await setAppBalanceBinding(current.appId, {
    ...(args.live === undefined ? {} : { live: args.live }),
    ...(args.sandbox === undefined ? {} : { sandbox: args.sandbox }),
    ...(args.authority === undefined ? {} : { authority: args.authority }),
  });
  console.log("updated:", updated);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
