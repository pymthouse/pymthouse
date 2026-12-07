/**
 * Moving an app user's OpenMeter balance into their allocation in the app's tenant, after the app moved
 * (docs/adr-app-tenants.md, "Moving an app"). Each user is moved on their own, by the system: the batch
 * (`/api/internal/clearinghouse/migrations`), and after each request the user pays for.
 *
 * The order keeps money from moving twice or being spent on both rails:
 *
 *   1. The app moved. Its flip (app-migration.ts) closed every OpenMeter spend path of its users, and its
 *      users were enrolled. Only a merchant app's users hold balances of their own (others are billed to the
 *      owner), and only on the live plane: sandbox balances start at $0 (owner decision, 2026-12-06).
 *   2. Quiet period, from the flip. Authorities are cached, signer tokens live five minutes and metering
 *      lags behind usage, so the balance is read only after the window.
 *   3. Snapshot, once. The user's credit for the app is frozen in the row: paid credit, and free credit,
 *      which is dropped (owner decision, 2026-12-06) and only recorded. A payment still arriving waits. A
 *      negative balance, or a grant from a source PymtHouse does not know (which would count as free and be
 *      dropped), goes to an operator. A user OpenMeter has no customer for has nothing to move.
 *   4. Credit from the row: paid credit 1:1, into the app's grant and then the user's allocation (made by
 *      the app's worker if they have none). Idempotent, so a retry repeats it safely.
 *   5. Check. The credit is read again: if it changed since the snapshot, an operator decides.
 *
 * The OpenMeter grants are not voided: the old rail refuses the app, so the credit cannot be spent.
 */
import { randomUUID } from "node:crypto";

import { and, asc, count, eq, gt, inArray, or, sql } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appBillingConfig,
  appMigrations,
  appUserBalanceMigrations,
  appUsers,
  developerApps,
  endUsers,
  oidcClients,
} from "@/db/schema";
import { moveIntoAppAllocation, PlatformGrantError, type CreditMove } from "@/lib/clearinghouse/platform-grant";
import { DEFAULT_QUIET_MS } from "@/lib/clearinghouse/wallet-migration";
import { readAppUserWallet, type AppUserWalletReader, type AppUserWalletReading } from "@/lib/openmeter/app-user-wallet-reading";
import { buildEndUserCustomerKey, buildOpenMeterCustomerKey } from "@/lib/openmeter/customer-key";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export type AppUserBalanceMigrationStatus = "enrolled" | "snapshotted" | "completed" | "needs_operator";

export type AppUserBalanceMigration = {
  id: string;
  appId: string;
  externalUserId: string;
  status: AppUserBalanceMigrationStatus;
  paidUsdMicros: bigint | null;
  freeUsdMicros: bigint | null;
  lastError: string | null;
};

/** The user's app, and its move once it is flipped. */
export type UserApp = {
  appId: string;
  publicClientId: string;
  billingMode: "merchant" | "owner_rollup" | null;
  /** The app's Stripe plane now; null when it has no billing configuration. */
  livemode: boolean | null;
  /** When the app was flipped, and its plane then; null while it is not moved. */
  flip: { flippedAt: Date; livemode: boolean | null } | null;
};

export type AppUserBalanceMigrationStore = {
  find(appId: string, externalUserId: string): Promise<AppUserBalanceMigration | null>;
  /** The user's row, made `enrolled` if there is none. */
  open(row: { id: string; appId: string; externalUserId: string }): Promise<AppUserBalanceMigration>;
  /** Freeze the figures of an `enrolled` row; a row already snapshotted is answered as it is. */
  snapshot(id: string, figures: { paidUsdMicros: bigint; freeUsdMicros: bigint }, at: Date): Promise<AppUserBalanceMigration>;
  finish(id: string, status: "completed" | "needs_operator", lastError: string | null, at: Date): Promise<AppUserBalanceMigration>;
  noteError(id: string, lastError: string): Promise<void>;
  /** Enrol every user of the app; answers how many were new. */
  enrolAll(appId: string): Promise<number>;
  /** How many moves wait for an operator, across every app. */
  countNeedingOperator(): Promise<number>;
  /** Hand a completed move to an operator; a row in any other state is answered as it is. */
  reopen(id: string, lastError: string, at: Date): Promise<AppUserBalanceMigration>;
  /** Rows not finished yet, by row id after `after` (keyset), so a blocked user never stalls a batch. */
  unfinished(limit: number, after: string | null): Promise<AppUserBalanceMigration[]>;
};

export type AppUserBalanceMigrationDeps = {
  now: () => Date;
  quietMs: number;
  /** The app, by its id or its public client id. */
  app: (appOrClientId: string) => Promise<UserApp | null>;
  /** Every OpenMeter customer key the user can have in the app. */
  customerKeys: (app: UserApp, externalUserId: string) => Promise<string[]>;
  readWallet: AppUserWalletReader;
  /** Credit the user's allocation in the app's tenant on the plane. */
  move: (app: { appId: string; livemode: boolean }, input: CreditMove) => Promise<void>;
  store: AppUserBalanceMigrationStore;
  newId: () => string;
};

export type AppUserBalanceMigrationResult =
  | { status: "blocked"; reason: "not_found" | "app_not_moved" }
  /** The app's users are billed to its owner, or it is on the sandbox plane, where balances start at $0. */
  | { status: "nothing_to_move"; reason: "billed_to_owner" | "sandbox" }
  /** A dry run, also before the app is flipped: the user's credit as it would be read now. Nothing was written. */
  | { status: "preview"; wallet: AppUserWalletReading }
  | { status: "waiting"; reason: "quiet_period" | "credit_pending"; until: Date | null }
  /** Not done yet, for a reason that may pass: call again. */
  | { status: "retry"; detail: string }
  | { status: "needs_operator"; migration: AppUserBalanceMigration }
  | { status: "completed"; migration: AppUserBalanceMigration };

type Step = { row: AppUserBalanceMigration } | { result: AppUserBalanceMigrationResult };

async function needsOperator(
  row: AppUserBalanceMigration,
  reason: string,
  deps: AppUserBalanceMigrationDeps,
): Promise<AppUserBalanceMigrationResult> {
  return { status: "needs_operator", migration: await deps.store.finish(row.id, "needs_operator", reason, deps.now()) };
}

async function snapshot(row: AppUserBalanceMigration, keys: string[], deps: AppUserBalanceMigrationDeps): Promise<Step> {
  const wallet = await deps.readWallet(keys);
  if (wallet.kind === "unreadable") {
    await deps.store.noteError(row.id, `wallet unreadable: ${wallet.detail}`);
    return { result: { status: "retry", detail: wallet.detail } };
  }
  if (wallet.kind === "none") {
    return { row: await deps.store.snapshot(row.id, { paidUsdMicros: 0n, freeUsdMicros: 0n }, deps.now()) };
  }
  if (wallet.pendingUsdMicros > 0n) return { result: { status: "waiting", reason: "credit_pending", until: null } };
  if (wallet.balanceUsdMicros < 0n) {
    return { result: await needsOperator(row, `negative_balance: the user owes ${-wallet.balanceUsdMicros} USD micros`, deps) };
  }
  if (wallet.unknownGrantNames.length > 0) {
    const names = wallet.unknownGrantNames.join(", ");
    return { result: await needsOperator(row, `unknown_grant_sources: ${names} would count as free and be dropped`, deps) };
  }
  const figures = { paidUsdMicros: wallet.paidUsdMicros, freeUsdMicros: wallet.freeUsdMicros };
  return { row: await deps.store.snapshot(row.id, figures, deps.now()) };
}

/** The plane the app was on when it was flipped, or is on now while it is not. */
function livemodeOf(app: UserApp): boolean | null {
  return app.flip ? app.flip.livemode : app.livemode;
}

async function credit(row: AppUserBalanceMigration, livemode: boolean, deps: AppUserBalanceMigrationDeps): Promise<Step> {
  const paid = row.paidUsdMicros ?? 0n;
  if (paid === 0n) return { row };
  try {
    await deps.move({ appId: row.appId, livemode }, { payerId: row.externalUserId, amountUsdMicros: paid, migrationId: row.id });
    return { row };
  } catch (err) {
    const refused = err instanceof PlatformGrantError && (err.code === "refused" || err.code === "key_reused");
    if (refused) return { result: await needsOperator(row, err.message, deps) };
    // Anything else may pass: the legs are idempotent, so the next run repeats them.
    const detail = err instanceof Error ? err.message : String(err);
    await deps.store.noteError(row.id, detail);
    return { result: { status: "retry", detail } };
  }
}

/** Read the credit again: it must be what was frozen, with nothing still arriving. */
async function check(
  row: AppUserBalanceMigration,
  keys: string[],
  deps: AppUserBalanceMigrationDeps,
): Promise<AppUserBalanceMigrationResult> {
  const wallet = await deps.readWallet(keys);
  if (wallet.kind === "unreadable") {
    await deps.store.noteError(row.id, `wallet unreadable: ${wallet.detail}`);
    return { status: "retry", detail: wallet.detail };
  }
  const now = wallet.kind === "read" ? wallet : { paidUsdMicros: 0n, freeUsdMicros: 0n, pendingUsdMicros: 0n };
  if (now.paidUsdMicros !== row.paidUsdMicros || now.freeUsdMicros !== row.freeUsdMicros || now.pendingUsdMicros > 0n) {
    return needsOperator(
      row,
      `wallet_changed: ${row.paidUsdMicros} paid and ${row.freeUsdMicros} free USD micros were frozen, the user now ` +
        `holds ${now.paidUsdMicros} paid and ${now.freeUsdMicros} free (${now.pendingUsdMicros} pending)`,
      deps,
    );
  }
  return { status: "completed", migration: await deps.store.finish(row.id, "completed", null, deps.now()) };
}

/**
 * Move the user's balance, as far as it can go now. A dry run (`apply: false`) reads the credit and
 * answers what would move, writing nothing. Call again on `waiting` and `retry`.
 */
export async function migrateAppUserBalance(
  appId: string,
  externalUserId: string,
  options: { apply: boolean },
  deps: AppUserBalanceMigrationDeps = defaultAppUserBalanceMigrationDeps,
): Promise<AppUserBalanceMigrationResult> {
  const app = await deps.app(appId);
  if (!app) return { status: "blocked", reason: "not_found" };
  if (app.billingMode !== "merchant") return { status: "nothing_to_move", reason: "billed_to_owner" };
  const livemode = livemodeOf(app);
  if (livemode !== true) return { status: "nothing_to_move", reason: "sandbox" };
  const existing = await deps.store.find(app.appId, externalUserId);
  if (existing?.status === "completed") return { status: "completed", migration: existing };
  if (existing?.status === "needs_operator") return { status: "needs_operator", migration: existing };

  const keys = await deps.customerKeys(app, externalUserId);
  if (!options.apply) return { status: "preview", wallet: await deps.readWallet(keys) };
  if (!app.flip) return { status: "blocked", reason: "app_not_moved" };

  const quietUntil = new Date(app.flip.flippedAt.getTime() + deps.quietMs);
  if (deps.now() < quietUntil) return { status: "waiting", reason: "quiet_period", until: quietUntil };

  let row = existing ?? (await deps.store.open({ id: deps.newId(), appId: app.appId, externalUserId }));
  if (row.status === "enrolled") {
    const step = await snapshot(row, keys, deps);
    if ("result" in step) return step.result;
    row = step.row;
  }
  const credited = await credit(row, livemode, deps);
  if ("result" in credited) return credited.result;
  return check(credited.row, keys, deps);
}

/**
 * After a request paid by a user of an app: carry their balance move as far as it can go, so their credit
 * follows them without waiting for the batch. Never throws; what it cannot do now is left to the batch.
 */
export async function moveAppUserBalanceOnUse(
  payer: { developerAppId: string; externalUserId: string },
  deps: AppUserBalanceMigrationDeps = defaultAppUserBalanceMigrationDeps,
): Promise<void> {
  try {
    const result = await migrateAppUserBalance(payer.developerAppId, payer.externalUserId, { apply: true }, deps);
    if (result.status === "needs_operator" || result.status === "retry") {
      console.warn("app-user-balance: not moved on use:", result.status);
    }
  } catch (err) {
    console.error("app-user-balance: move on use failed:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
  }
}

/**
 * A payment created before the app's flip can land after it, and still credit the user's OpenMeter wallet.
 * Before their move is snapshotted the snapshot counts it, and before it completes the check catches it.
 * After that the credit cannot be spent or moved automatically, so their completed move is handed to an
 * operator, who moves it. A user of a moved app with no row yet is enrolled, so the batch reads it. A
 * repeated grant credited nothing, so it is not late credit. Never throws: it runs after the credit, which
 * must stand.
 */
export async function noteLateOpenMeterCredit(
  input: {
    app: string;
    externalUserId: string;
    reference: string;
    /** Whether the grant credited anything: a key that had already granted (a redelivery) did not. */
    created: boolean;
  },
  deps: AppUserBalanceMigrationDeps = defaultAppUserBalanceMigrationDeps,
): Promise<void> {
  if (!input.created) return;
  try {
    const app = await deps.app(input.app);
    if (!app?.flip || livemodeOf(app) !== true || app.billingMode !== "merchant") return;
    const row =
      (await deps.store.find(app.appId, input.externalUserId)) ??
      (await deps.store.open({ id: deps.newId(), appId: app.appId, externalUserId: input.externalUserId }));
    if (row.status !== "completed") return;
    const detail = `late_credit: ${input.reference} credited OpenMeter after the move completed; move it by hand`;
    await deps.store.reopen(row.id, detail, deps.now());
    console.warn("app-user-balance: late OpenMeter credit handed to an operator:", sanitizeForLog(row.id));
  } catch (err) {
    console.error("app-user-balance: late credit not noted:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
  }
}

export type AppUserBalanceMigrationBatch = {
  results: { appId: string; externalUserId: string; result: AppUserBalanceMigrationResult }[];
  /** Pass as `after` for the next page; null after the last one. */
  next: string | null;
};

/**
 * Move a page of unfinished balances, by row id, each as far as it can go now. Page through with `next`;
 * start again from the beginning after the quiet period.
 */
export async function migrateUnfinishedAppUserBalances(
  input: { limit: number; after: string | null },
  deps: AppUserBalanceMigrationDeps = defaultAppUserBalanceMigrationDeps,
): Promise<AppUserBalanceMigrationBatch> {
  const rows = await deps.store.unfinished(input.limit, input.after);
  const results: AppUserBalanceMigrationBatch["results"] = [];
  for (const row of rows) {
    let result: AppUserBalanceMigrationResult;
    try {
      result = await migrateAppUserBalance(row.appId, row.externalUserId, { apply: true }, deps);
    } catch (err) {
      // One user's failure must not stop the page; theirs is retried on the next pass.
      result = { status: "retry", detail: err instanceof Error ? err.message : String(err) };
    }
    results.push({ appId: row.appId, externalUserId: row.externalUserId, result });
  }
  return { results, next: rows.length === input.limit ? (rows.at(-1)?.id ?? null) : null };
}

// --- defaults -------------------------------------------------------------------------------------------

type Row = typeof appUserBalanceMigrations.$inferSelect;

function migrationOf(row: Row): AppUserBalanceMigration {
  return {
    id: row.id,
    appId: row.appId,
    externalUserId: row.externalUserId,
    status: row.status,
    paidUsdMicros: row.paidUsdMicros,
    freeUsdMicros: row.freeUsdMicros,
    lastError: row.lastError,
  };
}

async function byId(id: string): Promise<AppUserBalanceMigration> {
  const [row] = await db.select().from(appUserBalanceMigrations).where(eq(appUserBalanceMigrations.id, id)).limit(1);
  if (!row) throw new Error(`App user balance migration ${id} vanished`);
  return migrationOf(row);
}

export const drizzleAppUserBalanceMigrationStore: AppUserBalanceMigrationStore = {
  find: async (appId, externalUserId) => {
    const [row] = await db
      .select()
      .from(appUserBalanceMigrations)
      .where(and(eq(appUserBalanceMigrations.appId, appId), eq(appUserBalanceMigrations.externalUserId, externalUserId)))
      .limit(1);
    return row ? migrationOf(row) : null;
  },

  open: async ({ id, appId, externalUserId }) => {
    await db
      .insert(appUserBalanceMigrations)
      .values({ id, appId, externalUserId, status: "enrolled" })
      .onConflictDoNothing({ target: [appUserBalanceMigrations.appId, appUserBalanceMigrations.externalUserId] });
    const found = await drizzleAppUserBalanceMigrationStore.find(appId, externalUserId);
    if (!found) throw new Error("App user balance migration vanished after a conflicting insert");
    return found;
  },

  snapshot: async (id, figures, at) => {
    await db
      .update(appUserBalanceMigrations)
      .set({ ...figures, status: "snapshotted", snapshottedAt: at, lastError: null, updatedAt: at })
      .where(and(eq(appUserBalanceMigrations.id, id), eq(appUserBalanceMigrations.status, "enrolled")));
    return byId(id);
  },

  finish: async (id, status, lastError, at) => {
    await db
      .update(appUserBalanceMigrations)
      .set({ status, lastError, completedAt: status === "completed" ? at : null, updatedAt: at })
      .where(and(eq(appUserBalanceMigrations.id, id), inArray(appUserBalanceMigrations.status, ["enrolled", "snapshotted"])));
    return byId(id);
  },

  noteError: async (id, lastError) => {
    await db
      .update(appUserBalanceMigrations)
      .set({ lastError, updatedAt: new Date() })
      .where(eq(appUserBalanceMigrations.id, id));
  },

  enrolAll: async (appId) => {
    const users = sql`(select ${endUsers.externalUserId} as external_user_id from ${endUsers}
      where ${endUsers.appId} = ${appId} and ${endUsers.externalUserId} is not null
      union select ${appUsers.externalUserId} from ${appUsers} where ${appUsers.clientId} = ${appId})`;
    const result = await db.execute(sql`
      insert into ${appUserBalanceMigrations} (id, app_id, external_user_id, status)
      select gen_random_uuid()::text, ${appId}, users.external_user_id, 'enrolled'
      from ${users} as users
      on conflict (app_id, external_user_id) do nothing
      returning id`);
    return result.length;
  },

  reopen: async (id, lastError, at) => {
    await db
      .update(appUserBalanceMigrations)
      .set({ status: "needs_operator", lastError, updatedAt: at })
      .where(and(eq(appUserBalanceMigrations.id, id), eq(appUserBalanceMigrations.status, "completed")));
    return byId(id);
  },

  countNeedingOperator: async () => {
    const [row] = await db
      .select({ n: count() })
      .from(appUserBalanceMigrations)
      .where(eq(appUserBalanceMigrations.status, "needs_operator"));
    return row?.n ?? 0;
  },

  unfinished: async (limit, after) =>
    (
      await db
        .select()
        .from(appUserBalanceMigrations)
        .where(
          and(
            inArray(appUserBalanceMigrations.status, ["enrolled", "snapshotted"]),
            after === null ? undefined : gt(appUserBalanceMigrations.id, after),
          ),
        )
        .orderBy(asc(appUserBalanceMigrations.id))
        .limit(limit)
    ).map(migrationOf),
};

async function userApp(appId: string): Promise<UserApp | null> {
  const [row] = await db
    .select({
      appId: developerApps.id,
      publicClientId: oidcClients.clientId,
      billingMode: appBillingConfig.billingMode,
      livemode: appBillingConfig.stripeLivemode,
      flippedAt: appMigrations.flippedAt,
      flipLivemode: appMigrations.livemode,
    })
    .from(developerApps)
    .innerJoin(oidcClients, eq(oidcClients.id, developerApps.oidcClientId))
    .leftJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .leftJoin(appMigrations, eq(appMigrations.appId, developerApps.id))
    .where(or(eq(developerApps.id, appId.trim()), eq(oidcClients.clientId, appId.trim())))
    .limit(1);
  if (!row) return null;
  return {
    appId: row.appId,
    publicClientId: row.publicClientId,
    billingMode: row.billingMode === "merchant" || row.billingMode === "owner_rollup" ? row.billingMode : null,
    livemode: row.livemode ?? null,
    flip: row.flippedAt ? { flippedAt: row.flippedAt, livemode: row.flipLivemode } : null,
  };
}

/** The user's end-user customer keys in the app, and the legacy `clientId:externalUserId` key. */
async function customerKeys(app: UserApp, externalUserId: string): Promise<string[]> {
  const rows = await db
    .select({ id: endUsers.id })
    .from(endUsers)
    .where(and(eq(endUsers.appId, app.appId), eq(endUsers.externalUserId, externalUserId)));
  return [...rows.map((row) => buildEndUserCustomerKey(row.id)), buildOpenMeterCustomerKey(app.publicClientId, externalUserId)].filter(
    Boolean,
  );
}

export const defaultAppUserBalanceMigrationDeps: AppUserBalanceMigrationDeps = {
  now: () => new Date(),
  quietMs: DEFAULT_QUIET_MS,
  app: userApp,
  customerKeys,
  readWallet: readAppUserWallet,
  move: (app, input) => moveIntoAppAllocation(app, input),
  store: drizzleAppUserBalanceMigrationStore,
  newId: randomUUID,
};
