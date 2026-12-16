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
 * and copying the result to the older columns.
 *
 * `unusable` holds the apps that store an account this owner cannot use. Their
 * columns are left alone, so a change that replaces such an app's account must
 * take it out of the set.
 */
export async function changeOwnerProfiles<T>(
  ownerId: string,
  change: (tx: ConnectDb, unusable: Set<string>) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, ownerId))
      .for("no key update");
    const unusable = await takeInLegacyWrites(tx, ownerId);
    const result = await change(tx, unusable);
    await copyProfilesToLegacyColumns(tx, ownerId, unusable);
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
