/**
 * The M4 actors PymtHouse allots in an owner's tenant (docs/adr-owner-tenants.md), and
 * the operation reference of each allotment.
 */

/** The app owner's own actor. */
export function ownerActorId(ownerId: string): string {
  return `owner-${ownerId}`;
}

/** A user of the owner's apps, by `end_users.id`: one actor, and one allocation, each. */
export function endUserActorId(endUserId: string): string {
  return `eu_${endUserId}`;
}

/** One allotment per tenant and actor: asking again replays it and answers the same allocation. */
export function allotmentRef(tenantId: string, actorId: string): string {
  return `actor-allot:v1:${tenantId}:${actorId}`;
}
