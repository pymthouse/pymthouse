/** An owner's clearinghouse grants, one per M4 app and plane, as pages show them (`readOwnerGrants`). No server imports. */

export type OwnerGrantPlane = "live" | "sandbox";

export type OwnerGrantView = {
  status: string;
  /** What is left in the grant: allotted + unallotted. */
  heldUsdMicros: string;
  /** Everything the grant was funded with. */
  paidInUsdMicros: string;
  spentUsdMicros: string;
  /** In the app users' allocations, not yet spent. */
  allottedUsdMicros: string;
  /** In the grant, not yet in any allocation. */
  unallottedUsdMicros: string;
};

/** The app a grant is for: each app has its own tenant (docs/adr-app-tenants.md). */
export type OwnerGrantApp = { id: string; name: string };

export type OwnerGrantRead =
  | { app: OwnerGrantApp; plane: OwnerGrantPlane; kind: "ok"; grant: OwnerGrantView }
  | { app: OwnerGrantApp; plane: OwnerGrantPlane; kind: "unavailable" };

/** A stable key for one app's grant on one plane. */
export function grantReadKey(read: OwnerGrantRead): string {
  return `${read.app.id}:${read.plane}`;
}

/** Worth showing: a grant that was ever funded, or one that couldn't be read. */
export function isDisplayableGrant(read: OwnerGrantRead): boolean {
  return read.kind === "unavailable" || BigInt(read.grant.paidInUsdMicros) > 0n;
}

/** What the sidebar shows: the amount held on one plane, across the owner's apps. */
export type SidebarGrantLine = { plane: OwnerGrantPlane; heldUsdMicros: string };

const SIDEBAR_PLANES: readonly OwnerGrantPlane[] = ["live", "sandbox"];

/**
 * The sidebar's quiet lines: per plane, live first, the sum held by the owner's funded grants. A plane with
 * any grant that can't be read is left out of the sidebar (the billing page says which), so it never shows
 * a sum that is too low.
 */
export function sidebarGrantLines(reads: readonly OwnerGrantRead[]): SidebarGrantLine[] {
  return SIDEBAR_PLANES.flatMap((plane) => {
    const onPlane = reads.filter((read) => read.plane === plane);
    if (onPlane.some((read) => read.kind === "unavailable")) return [];
    const funded = onPlane.flatMap((read) => (read.kind === "ok" && isDisplayableGrant(read) ? [read.grant] : []));
    if (funded.length === 0) return [];
    const held = funded.reduce((sum, grant) => sum + BigInt(grant.heldUsdMicros), 0n);
    return [{ plane, heldUsdMicros: held.toString() }];
  });
}
