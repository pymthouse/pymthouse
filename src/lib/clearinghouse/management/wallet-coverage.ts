/**
 * The clearinghouse wallet beside the grants it must cover (docs/design-management-ui.md §4.1): the
 * engine's wallet report as it is given. Nothing is converted and no margin is computed; a person judges.
 */
import { m4Client, type M4WalletReport } from "@/lib/clearinghouse/m4-client";
import { within, type ClearinghouseReadDeps } from "@/lib/clearinghouse/management/tenant-grant";

export type WalletCoverage =
  | { kind: "ok"; report: M4WalletReport }
  /** The clearinghouse has no wallet route: its payment provider does not report the escrow. */
  | { kind: "not_reported" }
  | { kind: "unavailable" };

export type WalletCoverageDeps = ClearinghouseReadDeps<"getWalletReport">;

export const defaultWalletCoverageDeps: WalletCoverageDeps = { m4: m4Client, deadlineMs: 4_000 };

export async function readWalletCoverage(deps: WalletCoverageDeps = defaultWalletCoverageDeps): Promise<WalletCoverage> {
  const read = await within(deps.m4.getWalletReport(), deps.deadlineMs);
  if (read.kind === "applied") return { kind: "ok", report: read.value };
  if (read.kind === "permanent" && read.status === 404) return { kind: "not_reported" };
  console.warn("wallet-coverage: wallet report read failed", read.detail);
  return { kind: "unavailable" };
}
