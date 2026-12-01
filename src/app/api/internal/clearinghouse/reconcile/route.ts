import { NextResponse } from "next/server";

import { cronBearerAuthorized } from "@/lib/clearinghouse/cron-auth";
import { DEFAULT_RECONCILE_BATCH, reconcilePrepaidReceipts } from "@/lib/clearinghouse/reconcile";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

/**
 * GET or POST /api/internal/clearinghouse/reconcile[?limit=25]
 *
 * Replays prepaid receipts Stripe will not redeliver (see README, "Prepaid
 * credit through the M4 clearinghouse"). Auth: `Authorization: Bearer
 * $CRON_SECRET`. Returns counts for the leased batch. GET exists because
 * Vercel Cron calls with GET and that bearer header; both methods behave
 * identically.
 */
async function reconcile(request: Request): Promise<Response> {
  if (!cronBearerAuthorized(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const raw = new URL(request.url).searchParams.get("limit");
  const limit = raw === null ? DEFAULT_RECONCILE_BATCH : Number(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    return NextResponse.json({ error: "limit must be a positive integer" }, { status: 400 });
  }
  try {
    return NextResponse.json(await reconcilePrepaidReceipts({ limit }));
  } catch (err) {
    console.error(
      "[clearinghouse-reconcile] run failed:",
      sanitizeForLog(err instanceof Error ? err.message : String(err)),
    );
    return NextResponse.json({ error: "reconcile_failed" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return reconcile(request);
}

export async function POST(request: Request) {
  return reconcile(request);
}
