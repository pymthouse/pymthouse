import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { grantMissingStarterCredits } from "@/lib/clearinghouse/starter-credit";

const BATCH_LIMIT = 200;

/**
 * POST /api/v1/admin/billing/platform/starter-credits
 *
 * Grants starter credit, from the platform grant's promo, to builders already using the platform (active
 * PymtHouse users of the default app) who have none on its plane: up to 200 per call, oldest first. Stops
 * at the first one the promo cannot cover (`stoppedBy: "insufficient"`): fund the grant and call again.
 * New builders get theirs on first use.
 */
export const POST = withAdminGuard(async () => NextResponse.json(await grantMissingStarterCredits(BATCH_LIMIT)));
