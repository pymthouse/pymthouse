import type { WorkerAdminPort, WorkerResolver } from "@/lib/workers/types";

/** A resolver that answers the platform worker with this admin port for every owner, or no worker. */
export function workerOf(admin: WorkerAdminPort | null, audience = "https://worker.example.test"): WorkerResolver {
  return async () => (admin ? { kind: "platform", audience, admin } : null);
}
