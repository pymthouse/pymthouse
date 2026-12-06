import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { platformGrantProblem } from "@/lib/billing/platform-promo-http";
import { retryPendingPromo } from "@/lib/clearinghouse/platform-grant";

const RETRY_LIMIT = 100;

/**
 * POST /api/v1/admin/billing/platform/promo/retry
 *
 * Asks the clearinghouse again for platform grant funds and promo credits it never confirmed, under the
 * same operation refs, so nothing is paid twice. Answers how many were applied, refused or still pending.
 */
export const POST = withAdminGuard(async () => {
  try {
    return NextResponse.json(await retryPendingPromo(RETRY_LIMIT));
  } catch (err) {
    const problem = platformGrantProblem(err);
    if (problem) return problem;
    throw err;
  }
});
