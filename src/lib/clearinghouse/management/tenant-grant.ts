/**
 * One tenant's grant as pages show it, read under a deadline (docs/design-management-ui.md §4).
 *
 * A grant that cannot be read in time is `null`: unavailable, never $0. Shared by the owner's billing
 * page (`readOwnerGrants`) and the management views, so both show a grant the same way.
 */
import type { OwnerGrantView } from "@/lib/balance/owner-grant-view";
import type { M4Port, M4Result } from "@/lib/clearinghouse/m4-client";

/** How a management read reaches the clearinghouse: the read operations only, and how long a page waits. */
export type ClearinghouseReadDeps<Operation extends keyof M4Port> = {
  m4: Pick<M4Port, Operation>;
  deadlineMs: number;
};

/** The read's answer, or a transient failure once the deadline passes: a page never waits on one slow read. */
export function within<T>(read: Promise<M4Result<T>>, deadlineMs: number): Promise<M4Result<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<M4Result<T>>((resolve) => {
    timer = setTimeout(
      () => resolve({ kind: "transient", detail: `no answer within ${deadlineMs}ms` }),
      deadlineMs,
    );
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

export type TenantGrantRead = { kind: "ok"; grant: OwnerGrantView } | { kind: "unavailable"; detail: string };

export async function readTenantGrant(
  tenantId: string,
  deps: ClearinghouseReadDeps<"getGrant">,
): Promise<TenantGrantRead> {
  const read = await within(deps.m4.getGrant(tenantId), deps.deadlineMs);
  if (read.kind !== "applied") return { kind: "unavailable", detail: read.detail };
  const g = read.value;
  return {
    kind: "ok",
    grant: {
      status: g.status,
      heldUsdMicros: (g.allocatedUnspentUsdMicros + g.unallocatedUsdMicros).toString(),
      paidInUsdMicros: g.totalUsdMicros.toString(),
      spentUsdMicros: g.spentUsdMicros.toString(),
      allottedUsdMicros: g.allocatedUnspentUsdMicros.toString(),
      unallottedUsdMicros: g.unallocatedUsdMicros.toString(),
    },
  };
}
