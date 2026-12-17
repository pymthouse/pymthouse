/**
 * The one way to change an owner's merchant profiles, or which of them the
 * owner's apps use. A profile and every app on it have the same owner, so one
 * lock per owner keeps them all consistent.
 */
import { asc, eq, inArray, or } from "drizzle-orm";
import { db } from "@/db/index";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  users,
} from "@/db/schema";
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
 * Run `change` with the owners locked, between taking in what older code wrote
 * and copying the result to the older columns. Name every owner whose profiles
 * or apps it touches.
 *
 * `unusable` holds the apps whose active account is not their owner's to use.
 * They keep it but cannot charge on it, so a change that replaces such an app's
 * account must take it out of the set.
 */
export async function changeOwnerProfiles<T>(
  ownerIds: string[],
  change: (tx: ConnectDb, unusable: Set<string>) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    // In id order, so two changes naming the same owners cannot deadlock.
    const owners = await tx
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, ownerIds))
      .orderBy(asc(users.id))
      .for("no key update");
    const unusable = new Set<string>();
    for (const { id } of owners) {
      for (const appId of await takeInLegacyWrites(tx, id)) {
        unusable.add(appId);
      }
    }
    const result = await change(tx, unusable);
    for (const { id } of owners) {
      await copyProfilesToLegacyColumns(tx, id, unusable);
    }
    return result;
  });
}

/** The owners of the apps that store the account, on any plane. */
export async function listAccountAppOwnerIds(
  accountId: string,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ ownerId: developerApps.ownerId })
    .from(developerApps)
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .leftJoin(
      appStripeConnectAccounts,
      eq(appStripeConnectAccounts.clientId, developerApps.id),
    )
    .where(
      or(
        eq(appBillingConfig.stripeConnectedAccountId, accountId),
        eq(appStripeConnectAccounts.stripeConnectedAccountId, accountId),
      ),
    );
  return rows.map(({ ownerId }) => ownerId);
}

/**
 * Create the profile of an account that only older code stored. When
 * two owners stored it, one of them gets it and the other cannot use it.
 */
export async function createProfileFromLegacyColumns(
  accountId: string,
): Promise<void> {
  const ownerIds = await listAccountAppOwnerIds(accountId);
  await changeOwnerProfiles(ownerIds, async () => undefined);
}
