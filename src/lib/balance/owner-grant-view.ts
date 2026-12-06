/** An owner's clearinghouse grant as pages show it (`readOwnerGrants` reads it). No server imports. */

export type OwnerGrantPlane = "live" | "sandbox";

export type OwnerGrantView = {
  status: string;
  /** What is left in the grant: allotted + unallotted. */
  heldUsdMicros: string;
  /** Everything the grant was funded with. */
  paidInUsdMicros: string;
  spentUsdMicros: string;
  /** In allocations (end users', and the owner's own), not yet spent. */
  allottedUsdMicros: string;
  /** In the grant, not yet in any allocation. */
  unallottedUsdMicros: string;
};

export type OwnerGrantRead =
  | { plane: OwnerGrantPlane; kind: "ok"; grant: OwnerGrantView }
  | { plane: OwnerGrantPlane; kind: "unavailable" };

/** Worth showing: a grant that was ever funded, or one that couldn't be read. */
export function isDisplayableGrant(read: OwnerGrantRead): boolean {
  return read.kind === "unavailable" || BigInt(read.grant.paidInUsdMicros) > 0n;
}

/** A grant as the sidebar shows it: the amount held on one plane. */
export type SidebarGrantLine = { plane: OwnerGrantPlane; heldUsdMicros: string };

/**
 * The sidebar's quiet lines: each funded grant that could be read, live first. An unreadable plane is left
 * out of the sidebar (the billing page says it can't be read), so it never shows as $0.
 */
export function sidebarGrantLines(reads: readonly OwnerGrantRead[]): SidebarGrantLine[] {
  return reads.flatMap((read) =>
    read.kind === "ok" && isDisplayableGrant(read) ? [{ plane: read.plane, heldUsdMicros: read.grant.heldUsdMicros }] : [],
  );
}
