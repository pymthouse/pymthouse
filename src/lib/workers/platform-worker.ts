/**
 * The platform worker: PymtHouse's own work engine, serving every app's tenant, where
 * an app's jobs run unless its owner runs their own worker. Configured by environment:
 *
 * - ROUTER_ADMIN_URL: where the worker serves its engine's routes: its http(s) origin, with the
 *   path they sit under when the worker is a gateway that serves them under a prefix
 *   (`https://router.pymthouse.com/v2`); no credentials, query or fragment;
 * - ROUTER_ADMIN_TOKEN: its admin API key (`lpb bootstrap-admin` on the worker);
 * - ROUTER_TOKEN_AUDIENCE: its LPB_JWT_AUDIENCE, the `aud` of the tokens it accepts.
 *
 * Without all three there is no platform worker: apps' tenants are still made, and
 * registered with it once it is configured (deploy/builder/README.md).
 */
import { servedTenantsAdmin } from "@/lib/workers/adapters/served-tenants-admin";
import type { Worker } from "@/lib/workers/types";

export function platformWorker(): Worker | null {
  const url = process.env.ROUTER_ADMIN_URL?.trim();
  const token = process.env.ROUTER_ADMIN_TOKEN?.trim();
  const audience = process.env.ROUTER_TOKEN_AUDIENCE?.trim();
  if (!url || !token || !audience) return null;
  const parsed = new URL(url);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("ROUTER_ADMIN_URL must be an http(s) URL without credentials, query or fragment");
  }
  // Strip trailing slashes without a regex: the pattern `/\/+$/` trips the ReDoS rule.
  let path = parsed.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  const base = parsed.origin + path;
  return { kind: "platform", audience, admin: servedTenantsAdmin({ base, token }) };
}
