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
