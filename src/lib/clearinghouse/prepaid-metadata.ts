/**
 * The Stripe metadata a prepaid payment carries, written at payment creation
 * (Checkout, off-session auto-top-up) and read back by the webhook.
 *
 * Checkout pins the authority and the M4 ids per payment, so re-registering a
 * route or flipping an app's authority only affects payments created after.
 */
import type { PrepaidPurpose } from "@/lib/clearinghouse/receipts";

/** Payer id prefix for an owner wallet: `owner:<users.id>`. */
export const OWNER_PAYER_PREFIX = "owner:";

/** Metadata field naming the ledger a prepaid payment credits: `openmeter` or `m4`. */
export const CREDIT_AUTHORITY_FIELD = "pymthouse_credit_authority";
export const M4_METADATA = {
  purpose: "m4_purpose",
  payerId: "m4_payer_id",
  tenantId: "m4_tenant_id",
  actorId: "m4_actor_id",
  allocationId: "m4_allocation_id",
} as const;

/** The route a payment funds, as pinned in its metadata. */
export type PinnedRoute = {
  purpose: PrepaidPurpose;
  payerId: string;
  tenantId: string;
  actorId: string | null;
  allocationId: string | null;
};

export function openMeterPrepaidMetadata(): Record<string, string> {
  return { [CREDIT_AUTHORITY_FIELD]: "openmeter" };
}

export function m4PrepaidMetadata(route: PinnedRoute): Record<string, string> {
  const metadata: Record<string, string> = {
    [CREDIT_AUTHORITY_FIELD]: "m4",
    [M4_METADATA.purpose]: route.purpose,
    [M4_METADATA.payerId]: route.payerId,
    [M4_METADATA.tenantId]: route.tenantId,
  };
  if (route.actorId && route.allocationId) {
    metadata[M4_METADATA.actorId] = route.actorId;
    metadata[M4_METADATA.allocationId] = route.allocationId;
  }
  return metadata;
}
