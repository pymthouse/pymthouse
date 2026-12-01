import { NextRequest, NextResponse } from "next/server";

import {
  authorizeOwnerBillingM2m,
  readJsonObject,
} from "@/lib/billing/owner-billing-m2m-auth";
import {
  PaymentRouteError,
  registerEndUserRoute,
} from "@/lib/clearinghouse/payment-routes";

/**
 * PUT /api/v1/apps/{clientId}/users/{externalUserId}/clearinghouse-route
 *
 * Register (or replace) the M4 allocation an end user's prepaid payments
 * fund on one Stripe plane. Body: `{ livemode, actor_id, allocation_id }`.
 * The tenant is the app's admin-bound tenant for that plane (409 when the
 * plane is unbound). M4
 * must confirm the actor holds the allocation and it is not revoked. A
 * replacement affects only payments created afterwards. Auth: M2M Basic only.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; externalUserId: string }> },
) {
  const { id: clientId, externalUserId: raw } = await params;
  const auth = await authorizeOwnerBillingM2m(request, clientId);
  if (!auth) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (
    typeof body.livemode !== "boolean" ||
    typeof body.actor_id !== "string" ||
    typeof body.allocation_id !== "string"
  ) {
    return NextResponse.json(
      { error: "livemode (boolean), actor_id and allocation_id (strings) are required" },
      { status: 400 },
    );
  }

  let externalUserId: string;
  try {
    externalUserId = decodeURIComponent(raw);
  } catch {
    return NextResponse.json({ error: "Invalid externalUserId" }, { status: 400 });
  }

  try {
    const { route, openMeterStamp } = await registerEndUserRoute({
      app: auth.app.id,
      publicClientId: clientId,
      externalUserId,
      livemode: body.livemode,
      actorId: body.actor_id,
      allocationId: body.allocation_id,
    });
    return NextResponse.json({
      externalUserId: route.payerId,
      livemode: route.livemode,
      tenant_id: route.tenantId,
      actor_id: route.actorId,
      allocation_id: route.allocationId,
      openmeter_grant_metadata: openMeterStamp,
    });
  } catch (err) {
    if (err instanceof PaymentRouteError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    throw err;
  }
}
