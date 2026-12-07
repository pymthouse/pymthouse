import { NextResponse } from "next/server";

import { cronBearerAuthorized } from "@/lib/clearinghouse/cron-auth";
import { carryOnMigrations } from "@/lib/clearinghouse/migration-runner";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

/** Well inside the function's time, which the move's Konnect and clearinghouse calls share. */
const BUDGET_MS = 150_000;

export const maxDuration = 300;

/**
 * GET or POST /api/internal/clearinghouse/migrations
 *
 * Carries on every move off OpenMeter with a step left: flipped apps, then their users' balances
 * (docs/adr-app-tenants.md, "Moving an app"). Auth: `Authorization: Bearer $CRON_SECRET`. Answers how
 * many moves ended each way. GET exists because Vercel Cron calls with GET; both behave identically.
 */
async function run(request: Request): Promise<Response> {
  if (!cronBearerAuthorized(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(await carryOnMigrations({ budgetMs: BUDGET_MS }));
  } catch (err) {
    console.error("[clearinghouse-migrations] run failed:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
    return NextResponse.json({ error: "migrations_failed" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return run(request);
}

export async function POST(request: Request) {
  return run(request);
}
