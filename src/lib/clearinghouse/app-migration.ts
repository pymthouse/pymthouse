/**
 * Moving an app from OpenMeter to the clearinghouse (docs/adr-app-tenants.md, "Moving an app"). An owner
 * moves with all their apps; this is one app's part. The app's users' balances move in their own rows.
 *
 * The order:
 *
 *   1. Flip. The app's balance authority becomes m4. From then the old signer refuses the app at every
 *      balance, so its OpenMeter spending stops, and every OpenMeter money-in path refuses it (its plan
 *      checkouts and plan changes, the on-ramp, admin grants); a one-off top-up is routed to the
 *      clearinghouse. Its tenants are made on first need. `flipped_at` records when, after the flip took
 *      effect: the quiet period its users' balances wait for starts there.
 *   2. Users. A merchant app on the live plane enrols each of its users for their balance to move
 *      (app-user-balance-migration.ts), which happens after the quiet period. Sandbox balances start at $0.
 *   3. Plans. A merchant app's users' OpenMeter plans end (end-app-user-plans.ts): from the flip their usage
 *      is paid from their allocations, and no new period is charged. Its users' customers are found from
 *      the customer registry and by every key a user of the app can have, read-only. A failure leaves the
 *      step to the next run, which repeats it safely.
 *
 * The platform default app moves by its own path (the owner wallet moves, wallet-migration.ts).
 */
import { and, asc, eq, gt } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appBillingConfig,
  appMigrations,
  appUsers,
  billingCustomers,
  developerApps,
  endUsers,
  oidcClients,
} from "@/db/schema";
import { drizzleAppUserBalanceMigrationStore } from "@/lib/clearinghouse/app-user-balance-migration";
import { setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import {
  buildEndUserCustomerKey,
  buildOpenMeterCustomerKey,
  buildSandboxEndUserCustomerKey,
} from "@/lib/openmeter/customer-key";
import { endAppUserPlans, findStarterPlanIdentity } from "@/lib/openmeter/end-app-user-plans";
import { findKonnectCustomerId } from "@/lib/openmeter/konnect-customer-lookup";

export type AppMigrationStatus = "flipped" | "completed";

export type AppMigration = {
  appId: string;
  status: AppMigrationStatus;
  flippedAt: Date;
  livemode: boolean | null;
  subscriptionsCancelledAt: Date | null;
  lastError: string | null;
};

export type MovableApp = {
  appId: string;
  publicClientId: string;
  ownerId: string;
  onClearinghouse: boolean;
  isPlatformDefault: boolean;
  billingMode: "merchant" | "owner_rollup" | null;
  livemode: boolean | null;
};

export type AppMigrationStore = {
  find(appId: string): Promise<AppMigration | null>;
  /** The app's row, made `flipped` at `flippedAt` if there is none. */
  open(row: { appId: string; flippedAt: Date; livemode: boolean | null; createdBy: string | null }): Promise<AppMigration>;
  subscriptionsCancelled(appId: string, at: Date): Promise<AppMigration>;
  complete(appId: string, at: Date): Promise<AppMigration>;
  noteError(appId: string, lastError: string): Promise<void>;
  /** Rows still `flipped`, by app id after `after` (keyset). */
  unfinished(limit: number, after: string | null): Promise<AppMigration[]>;
};

export type AppMigrationDeps = {
  now: () => Date;
  loadApp: (appId: string) => Promise<MovableApp | null>;
  /** Set the app's balance authority to m4. */
  flip: (appId: string) => Promise<void>;
  /** Enrol every user of the app for their balance to move; answers how many were new. */
  enrolUsers: (appId: string) => Promise<number>;
  /** The OpenMeter customers of the app's users, by customer id: only those that exist. */
  customers: (app: MovableApp) => Promise<string[]>;
  /** End the customer's plans; answers how many were ended. Throws when it cannot. */
  endPlans: (app: MovableApp, customerId: string) => Promise<number>;
  store: AppMigrationStore;
};

export type AppMigrationResult =
  | { status: "blocked"; reason: "not_found" | "platform_default" }
  /** A dry run: nothing was written. `customers` is how many customers' plans the move would end. */
  | { status: "preview"; app: MovableApp; customers: number }
  /** Flipped, with a step left that may pass: call again. `lastError` on the row says what failed. */
  | { status: "retry"; detail: string; migration: AppMigration }
  | { status: "completed"; migration: AppMigration; plansEnded: number };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The customers whose plans the move ends: a merchant app's users'. Users of an app billed to its owner
 * cannot hold plans of their own (checkout refuses them).
 */
async function customersToCheck(app: MovableApp, deps: AppMigrationDeps): Promise<string[]> {
  return app.billingMode === "merchant" ? deps.customers(app) : [];
}

async function endPlans(
  app: MovableApp,
  row: AppMigration,
  deps: AppMigrationDeps,
): Promise<{ row: AppMigration; ended: number } | { failed: string }> {
  let ended = 0;
  const failures: string[] = [];
  let customers: string[];
  try {
    customers = await customersToCheck(app, deps);
  } catch (err) {
    customers = [];
    failures.push(`customers not listed: ${errorText(err)}`);
  }
  for (const customerId of customers) {
    try {
      ended += await deps.endPlans(app, customerId);
    } catch (err) {
      failures.push(`${customerId}: ${errorText(err)}`);
    }
  }
  if (failures.length > 0) {
    const detail = `plans not ended (${failures.length}): ${failures.slice(0, 5).join("; ")}`;
    await deps.store.noteError(row.appId, detail);
    return { failed: detail };
  }
  return { row: await deps.store.subscriptionsCancelled(row.appId, deps.now()), ended };
}

/**
 * Move the app, as far as it can go now. A dry run (`apply: false`) answers what the move would do,
 * writing nothing. Call again on `retry`.
 */
export async function migrateApp(
  appId: string,
  options: { apply: boolean; adminId: string | null },
  deps: AppMigrationDeps = defaultAppMigrationDeps,
): Promise<AppMigrationResult> {
  const app = await deps.loadApp(appId);
  if (!app) return { status: "blocked", reason: "not_found" };
  if (app.isPlatformDefault) return { status: "blocked", reason: "platform_default" };
  const existing = await deps.store.find(app.appId);
  if (existing?.status === "completed") return { status: "completed", migration: existing, plansEnded: 0 };
  if (!options.apply) return { status: "preview", app, customers: (await customersToCheck(app, deps)).length };

  if (!app.onClearinghouse) await deps.flip(app.appId);
  // Recorded after the flip took effect, so the quiet period never starts before it.
  const row =
    existing ?? (await deps.store.open({ appId: app.appId, flippedAt: deps.now(), livemode: app.livemode, createdBy: options.adminId }));

  if (app.billingMode === "merchant" && app.livemode === true) {
    try {
      await deps.enrolUsers(app.appId);
    } catch (err) {
      const detail = `users not enrolled: ${errorText(err)}`;
      await deps.store.noteError(row.appId, detail);
      return { status: "retry", detail, migration: row };
    }
  }

  let ended = 0;
  let current = row;
  if (!current.subscriptionsCancelledAt) {
    const step = await endPlans(app, current, deps);
    if ("failed" in step) return { status: "retry", detail: step.failed, migration: current };
    current = step.row;
    ended = step.ended;
  }
  return { status: "completed", migration: await deps.store.complete(current.appId, deps.now()), plansEnded: ended };
}

export type AppMigrationBatch = {
  results: { appId: string; result: AppMigrationResult }[];
  /** Pass as `after` for the next page; null after the last one. */
  next: string | null;
};

/** Carry on with a page of flipped apps whose move has a step left, by app id. */
export async function migrateUnfinishedApps(
  input: { limit: number; after: string | null; adminId: string | null },
  deps: AppMigrationDeps = defaultAppMigrationDeps,
): Promise<AppMigrationBatch> {
  const rows = await deps.store.unfinished(input.limit, input.after);
  const results: AppMigrationBatch["results"] = [];
  for (const row of rows) {
    let result: AppMigrationResult;
    try {
      result = await migrateApp(row.appId, { apply: true, adminId: input.adminId }, deps);
    } catch (err) {
      // One app's failure must not stop the page; it is retried on the next pass.
      result = { status: "retry", detail: errorText(err), migration: row };
    }
    results.push({ appId: row.appId, result });
  }
  return { results, next: rows.length === input.limit ? (rows.at(-1)?.appId ?? null) : null };
}

// --- defaults -------------------------------------------------------------------------------------------

/**
 * The OpenMeter customers of the app's users. The customer registry is written best-effort, so every key a
 * user of the app can have is also looked up: live and sandbox end-user keys, and the legacy
 * `clientId:externalUserId`. Lookups are read-only.
 */
export async function appUserCustomers(
  app: Pick<MovableApp, "appId" | "publicClientId">,
  lookup: (customerKey: string) => Promise<string | null> = findKonnectCustomerId,
): Promise<string[]> {
  const registered = await db
    .select({ id: billingCustomers.openmeterCustomerId })
    .from(billingCustomers)
    .where(and(eq(billingCustomers.clientId, app.appId), eq(billingCustomers.kind, "end_user")));
  const endUserRows = await db.select({ id: endUsers.id }).from(endUsers).where(eq(endUsers.appId, app.appId));
  const userRows = await db
    .select({ externalUserId: appUsers.externalUserId })
    .from(appUsers)
    .where(eq(appUsers.clientId, app.appId));
  const keys = [
    ...endUserRows.flatMap((row) => [buildEndUserCustomerKey(row.id), buildSandboxEndUserCustomerKey(row.id)]),
    ...userRows.map((row) => buildOpenMeterCustomerKey(app.publicClientId, row.externalUserId)),
  ].filter(Boolean);
  const found = new Set(registered.map((row) => row.id));
  for (const key of new Set(keys)) {
    const id = await lookup(key);
    if (id) found.add(id);
  }
  return [...found];
}

async function loadMovableApp(appId: string): Promise<MovableApp | null> {
  const [row] = await db
    .select({
      appId: developerApps.id,
      publicClientId: oidcClients.clientId,
      ownerId: developerApps.ownerId,
      authority: developerApps.balanceAuthority,
      isPlatformDefault: developerApps.isPlatformDefault,
      billingMode: appBillingConfig.billingMode,
      livemode: appBillingConfig.stripeLivemode,
    })
    .from(developerApps)
    .innerJoin(oidcClients, eq(oidcClients.id, developerApps.oidcClientId))
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .where(eq(developerApps.id, appId.trim()))
    .limit(1);
  if (!row) return null;
  return {
    appId: row.appId,
    publicClientId: row.publicClientId,
    ownerId: row.ownerId,
    onClearinghouse: row.authority === "m4",
    isPlatformDefault: row.isPlatformDefault === 1,
    billingMode: row.billingMode === "merchant" || row.billingMode === "owner_rollup" ? row.billingMode : null,
    livemode: row.livemode ?? null,
  };
}

type Row = typeof appMigrations.$inferSelect;

function migrationOf(row: Row): AppMigration {
  return {
    appId: row.appId,
    status: row.status,
    flippedAt: row.flippedAt,
    livemode: row.livemode,
    subscriptionsCancelledAt: row.subscriptionsCancelledAt,
    lastError: row.lastError,
  };
}

async function byAppId(appId: string): Promise<AppMigration> {
  const found = await drizzleAppMigrationStore.find(appId);
  if (!found) throw new Error(`App migration ${appId} vanished`);
  return found;
}

export const drizzleAppMigrationStore: AppMigrationStore = {
  find: async (appId) => {
    const [row] = await db.select().from(appMigrations).where(eq(appMigrations.appId, appId)).limit(1);
    return row ? migrationOf(row) : null;
  },

  open: async ({ appId, flippedAt, livemode, createdBy }) => {
    await db
      .insert(appMigrations)
      .values({ appId, status: "flipped", flippedAt, livemode, createdBy })
      .onConflictDoNothing({ target: appMigrations.appId });
    return byAppId(appId);
  },

  subscriptionsCancelled: async (appId, at) => {
    await db
      .update(appMigrations)
      .set({ subscriptionsCancelledAt: at, lastError: null, updatedAt: at })
      .where(and(eq(appMigrations.appId, appId), eq(appMigrations.status, "flipped")));
    return byAppId(appId);
  },

  complete: async (appId, at) => {
    await db
      .update(appMigrations)
      .set({ status: "completed", lastError: null, updatedAt: at })
      .where(and(eq(appMigrations.appId, appId), eq(appMigrations.status, "flipped")));
    return byAppId(appId);
  },

  noteError: async (appId, lastError) => {
    await db.update(appMigrations).set({ lastError, updatedAt: new Date() }).where(eq(appMigrations.appId, appId));
  },

  unfinished: async (limit, after) =>
    (
      await db
        .select()
        .from(appMigrations)
        .where(and(eq(appMigrations.status, "flipped"), after === null ? undefined : gt(appMigrations.appId, after)))
        .orderBy(asc(appMigrations.appId))
        .limit(limit)
    ).map(migrationOf),
};

export const defaultAppMigrationDeps: AppMigrationDeps = {
  now: () => new Date(),
  loadApp: loadMovableApp,
  flip: async (appId) => {
    await setAppBalanceBinding(appId, { authority: "m4" });
  },
  enrolUsers: (appId) => drizzleAppUserBalanceMigrationStore.enrolAll(appId),
  customers: (app) => appUserCustomers(app),
  endPlans: async (app, customerId) => endAppUserPlans(customerId, await findStarterPlanIdentity(app.publicClientId)),
  store: drizzleAppMigrationStore,
};
