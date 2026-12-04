/**
 * Which worker runs an owner's jobs on a Stripe plane: the one place that decides it.
 * Every owner's jobs run on the platform worker until owners can register their own.
 */
import { platformWorker } from "@/lib/workers/platform-worker";
import type { WorkerResolver } from "@/lib/workers/types";

export const resolveWorker: WorkerResolver = async () => platformWorker();

/** Whether `audience` is a worker's: a token request naming it as its resource is for a router token. */
export function isWorkerAudience(audience: string): boolean {
  return platformWorker()?.audience === audience;
}
