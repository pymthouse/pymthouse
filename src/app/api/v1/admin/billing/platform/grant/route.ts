import { NextResponse } from "next/server";

import { withAdminGuard } from "@/lib/api-guards";
import { platformGrantJson, platformGrantProblem } from "@/lib/billing/platform-promo-http";
import { readPlatformGrant } from "@/lib/clearinghouse/platform-grant";

/**
 * GET /api/v1/admin/billing/platform/grant
 *
 * The platform default app's grant on its plane, which holds builders' accounts: the clearinghouse's
 * figures (`grant`, null when it can't be read now) and the promo the admin funded, drew and has left.
 * 409 until the default app is on the clearinghouse with a plane.
 */
export const GET = withAdminGuard(async () => {
  try {
    return NextResponse.json(platformGrantJson(await readPlatformGrant()));
  } catch (err) {
    const problem = platformGrantProblem(err);
    if (problem) return problem;
    throw err;
  }
});
