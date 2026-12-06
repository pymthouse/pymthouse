/**
 * The M4 actors PymtHouse allots in an app's tenant (docs/adr-app-tenants.md), and
 * the operation reference of each allotment.
 */

/**
 * A user of an app, by `end_users.id`: one actor, and one allocation, each. A builder's own
 * allocation is theirs as a user of the platform default app.
 */
export function endUserActorId(endUserId: string): string {
  return `eu_${endUserId}`;
}

/**
 * The retired per-tenant owner actors (`owner-{users.id}`): an owner now pays from their builder
 * account. Some still exist at the clearinghouse, so no payment route may name one.
 */
export function isRetiredOwnerActor(actorId: string): boolean {
  return actorId.startsWith("owner-");
}

/** One allotment per tenant and actor: asking again replays it and answers the same allocation. */
export function allotmentRef(tenantId: string, actorId: string): string {
  return `actor-allot:v1:${tenantId}:${actorId}`;
}
