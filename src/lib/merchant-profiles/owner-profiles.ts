/**
 * The one way to change an owner's merchant profiles, or which of them the
 * owner's apps use. A profile and every app on it have the same owner, so one
 * lock per owner keeps them all consistent.
 */
import { eq } from "drizzle-orm";
import { db } from "@/db/index";
import { appBillingConfig, developerApps, users } from "@/db/schema";
import type { ConnectDb } from "./account";
import {
  copyProfilesToLegacyColumns,
  takeInLegacyWrites,
} from "./legacy-columns";

export async function getAppOwnerId(appId: string): Promise<string> {
  const [app] = await db
    .select({ ownerId: developerApps.ownerId })
    .from(developerApps)
    .where(eq(developerApps.id, appId))
    .limit(1);
  if (!app) {
    throw new Error("App not found");
  }
  return app.ownerId;
}

/**
 * Run `change` with the owner locked, between taking in what older code wrote
 * and copying the result to the older columns. `appId` is the app being
 * changed, if it is one app.
 */
export async function changeOwnerProfiles<T>(
  ownerId: string,
  change: (tx: ConnectDb) => Promise<T>,
  appId?: string,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, ownerId))
      .for("no key update");
    const unusable = await takeInLegacyWrites(tx, ownerId);
    const result = await change(tx);
    await copyProfilesToLegacyColumns(
      tx,
      ownerId,
      unusable.filter((id) => id !== appId),
    );
    return result;
  });
}

/**
 * Create the profile of an account that only older code stored. When
 * two owners stored it, one of them gets it and the other cannot use it.
 */
export async function createProfileFromLegacyColumns(
  accountId: string,
): Promise<void> {
  const rows = await db
    .selectDistinct({ ownerId: developerApps.ownerId })
    .from(appBillingConfig)
    .innerJoin(developerApps, eq(developerApps.id, appBillingConfig.clientId))
    .where(eq(appBillingConfig.stripeConnectedAccountId, accountId));
  for (const { ownerId } of rows) {
    await changeOwnerProfiles(ownerId, async () => undefined);
  }
}
