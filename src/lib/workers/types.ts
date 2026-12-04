/**
 * Workers: builder-core engines in the `work` role, where an app's jobs run. PymtHouse
 * is the control plane for every worker: it mints the tokens a worker trusts, allots
 * each payer's allocation in the app owner's M4 tenant through the worker, and reads
 * balances and usage. Jobs go to the worker directly, never through PymtHouse.
 *
 * The platform worker is PymtHouse's own and serves every owner's tenant (builder-core
 * D89, served tenants). A builder may run their own worker instead.
 */
import type { M4Result } from "@/lib/clearinghouse/m4-client";

export type ServedTenant = { tenantId: string; home: boolean };

/** What PymtHouse asks of a worker on an owner's behalf. */
export type WorkerAdminPort = {
  served(): Promise<M4Result<ServedTenant[]>>;
  register(tenantId: string, key: string): Promise<M4Result>;
  /**
   * Allot the actor a $0 allocation from the tenant's grant. A repeat of `ref` answers
   * the same allocation, so a lost answer is recovered by asking again.
   */
  allot(tenantId: string, actorId: string, label: string, ref: string): Promise<M4Result<{ allocationId: string }>>;
};

export type Worker = {
  kind: "platform";
  /** The `aud` of this worker's router tokens: its LPB_JWT_AUDIENCE. */
  audience: string;
  admin: WorkerAdminPort;
};

/** The worker that runs an owner's jobs on a Stripe plane, or null when there is none. */
export type WorkerResolver = (ownerId: string, livemode: boolean) => Promise<Worker | null>;
