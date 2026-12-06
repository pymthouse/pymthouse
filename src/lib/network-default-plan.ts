import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import { plans } from "@/db/schema";
import { NETWORK_DEFAULT_PLAN_INTERNAL_NAME } from "@/lib/network-default-plan-display";

export {
  NETWORK_DEFAULT_PLAN_DISPLAY_NAME,
  NETWORK_DEFAULT_PLAN_INTERNAL_NAME,
  planDisplayName,
} from "@/lib/network-default-plan-display";

export type DbExecutor = Pick<typeof db, "select" | "insert" | "update" | "delete" | "transaction">;

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code: unknown }).code
      : undefined;
  return msg.includes("unique") || msg.includes("duplicate") || code === "23505";
}

export async function selectNetworkDefaultPlan(
  clientId: string,
  executor: Pick<typeof db, "select"> = db,
): Promise<typeof plans.$inferSelect | undefined> {
  const rows = await executor
    .select()
    .from(plans)
    .where(and(eq(plans.clientId, clientId), eq(plans.isNetworkDefault, true)))
    .limit(1);
  return rows[0];
}

export async function getOrCreateNetworkDefaultPlan(
  clientId: string,
  executor: Pick<typeof db, "select" | "insert"> = db,
): Promise<typeof plans.$inferSelect> {
  const existing = await selectNetworkDefaultPlan(clientId, executor);
  if (existing) {
    return existing;
  }
  const now = new Date().toISOString();
  const id = randomUUID();
  try {
    await executor.insert(plans).values({
      id,
      clientId,
      name: NETWORK_DEFAULT_PLAN_INTERNAL_NAME,
      type: "free",
      priceAmount: "0",
      priceCurrency: "USD",
      status: "active",
      billingCycle: "monthly",
      isNetworkDefault: true,
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    if (!isUniqueConstraintError(err)) {
      throw err;
    }
  }
  const created = await selectNetworkDefaultPlan(clientId, executor);
  if (!created) {
    throw new Error("getOrCreateNetworkDefaultPlan: insert/re-read did not find network default");
  }
  return created;
}
