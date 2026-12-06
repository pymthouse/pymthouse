/**
 * A builder's own account (docs/adr-app-tenants.md): their allocation as a user of the
 * platform default app, in that app's tenant. An app owner's own usage, from any of their
 * apps, is paid from it, so an owner has one balance however many apps they own. The users of
 * a developer's app are that app's alone, with allocations in its own tenant.
 *
 * The account is made on first need (an owner's token, a top-up), not at sign-up: a builder who
 * never pays for anything has none. Its allocation is allotted by the payment route when it is
 * first funded or used.
 */
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";

import { db } from "@/db/index";
import { appUsers } from "@/db/schema";
import { loadAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { getPlatformDefaultApp } from "@/lib/platform-default-app";

/** The app whose users are builders, each with their own account. */
export type BuilderAccountApp = { developerAppId: string; publicClientId: string };

/** The platform default app, or null when there is none. */
export async function builderAccountApp(): Promise<BuilderAccountApp | null> {
  const found = await getPlatformDefaultApp();
  return found ? { developerAppId: found.app.id, publicClientId: found.clientId } : null;
}

/**
 * Make the builder a user of the platform default app, keyed by their PymtHouse user id, unless
 * they are one. Returns whether the account is active: an operator's suspension stands, so a
 * suspended account is never reactivated here.
 */
export async function ensureBuilderAccount(app: BuilderAccountApp, userId: string): Promise<boolean> {
  const externalUserId = userId.trim();
  if (!externalUserId) throw new Error("A builder account needs a user id");
  await db
    .insert(appUsers)
    .values({
      id: uuidv4(),
      clientId: app.developerAppId,
      externalUserId,
      email: null,
      status: "active",
      role: "user",
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: [appUsers.clientId, appUsers.externalUserId] });
  const [row] = await db
    .select({ status: appUsers.status })
    .from(appUsers)
    .where(and(eq(appUsers.clientId, app.developerAppId), eq(appUsers.externalUserId, externalUserId)))
    .limit(1);
  return row?.status === "active";
}

/** The platform default app when builders' accounts are on the clearinghouse (`m4`), else null. */
export async function clearinghouseBuilderAccountApp(): Promise<BuilderAccountApp | null> {
  const app = await builderAccountApp();
  if (!app) return null;
  return (await loadAppBalanceBinding(app.developerAppId))?.authority === "m4" ? app : null;
}
