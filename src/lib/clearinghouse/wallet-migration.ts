/**
 * Moving a payer's OpenMeter owner wallet into their builder account: their allocation as a user of the
 * platform default app (docs/adr-app-tenants.md, "Moving an owner"). A payer is the default app user the
 * wallet belongs to: a PymtHouse user, or an agent.
 *
 * The order keeps money from moving twice or being spent on both rails:
 *
 *   1. Preflight. The default app is on the clearinghouse with a plane, and every other app the payer owns
 *      is too: the old signer refuses M4 apps at every balance. No move has started on the other plane:
 *      it is one wallet, moved once.
 *   2. Quiet period. The time the payer's last spend path closed is recorded (quiesced_at). From then the
 *      old signer's mint refuses every token the wallet would pay for, whatever the app
 *      (wallet-move-state.ts), so an app made later cannot spend it either. The wallet is read only after
 *      the window: authorities are cached, signer tokens live five minutes and metering lags behind usage.
 *   3. Snapshot, once. Prepaid credit and the Starter trial left are frozen in the row, and the starter
 *      credit is decided from them. A retry credits from the row and never reads OpenMeter for amounts
 *      again. A payment still arriving (Konnect `pending`) waits; Owner Paid and a negative balance go to
 *      an operator. A payer with no wallet has nothing to move: their row is removed, and they get starter
 *      credit on first use like any new builder.
 *   4. Credit from the row, into the payer's builder account (made if they have none): paid credit 1:1, then
 *      free credit and the starter credit from promo. Konnect keeps one balance; its grants' sources split it,
 *      free credit taken as spent first. All three are idempotent, so a retry repeats them safely. When promo
 *      is short the move waits for an operator to fund it, then carries on.
 *   5. Check. The wallet is read again: if its credit changed since the snapshot (a payment that landed in
 *      OpenMeter after all), an operator decides.
 *
 * The OpenMeter grants are not voided: the old rail refuses the payer's apps, so the wallet cannot be
 * spent, and the row records what was moved.
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { appUsers, developerApps, oidcClients, ownerWalletMigrations, users } from "@/db/schema";
import { loadAppLivemode } from "@/lib/clearinghouse/authority";
import {
  clearinghouseBuilderAccountApp,
  ensureBuilderAccount,
  type BuilderAccountApp,
} from "@/lib/clearinghouse/builder-account";
import { drawPlatformPromo, moveIntoBuilderAccount, PlatformGrantError } from "@/lib/clearinghouse/platform-grant";
import { migrationStarterCredit } from "@/lib/clearinghouse/starter-credit";
import { readOwnerWallet, type OwnerWalletReader, type OwnerWalletReading } from "@/lib/openmeter/owner-wallet-reading";

/** Long enough for the authority cache (30 s), signer reauthorization (60 s) and metering to catch up. */
export const DEFAULT_QUIET_MS = 15 * 60_000;

export type WalletMigrationStatus = "enrolled" | "snapshotted" | "completed" | "needs_operator";

export type WalletMigration = {
  id: string;
  payerId: string;
  livemode: boolean;
  status: WalletMigrationStatus;
  quiescedAt: Date | null;
  paidUsdMicros: bigint | null;
  freeUsdMicros: bigint | null;
  trialUsdMicros: bigint | null;
  starterUsdMicros: bigint | null;
  lastError: string | null;
};

export type WalletSnapshot = {
  paidUsdMicros: bigint;
  freeUsdMicros: bigint;
  trialUsdMicros: bigint;
  starterUsdMicros: bigint;
};

export type WalletMigrationStore = {
  find(payerId: string, livemode: boolean): Promise<WalletMigration | null>;
  /** The payer's row on the plane, made `enrolled` if there is none. */
  open(row: { id: string; payerId: string; livemode: boolean; createdBy: string | null }): Promise<WalletMigration>;
  /** Record when the payer's last spend path closed, unless it is recorded. */
  markQuiesced(id: string, at: Date): Promise<WalletMigration>;
  /** Freeze the figures of an `enrolled` row; a row already snapshotted is answered as it is. */
  snapshot(id: string, figures: WalletSnapshot, at: Date): Promise<WalletMigration>;
  /** Record the starter credit actually drawn, when an earlier one stands at another amount. */
  recordStarter(id: string, amountUsdMicros: bigint): Promise<WalletMigration>;
  finish(id: string, status: "completed" | "needs_operator", lastError: string | null, at: Date): Promise<WalletMigration>;
  /** Remove a row with nothing to move, so the payer is treated as any new builder. */
  release(id: string): Promise<void>;
  noteError(id: string, lastError: string): Promise<void>;
  /** Enrol every PymtHouse user and every member of the default app on the plane; answers how many were new. */
  enrolAll(app: BuilderAccountApp, livemode: boolean, createdBy: string | null): Promise<number>;
  /** Rows not finished yet, by payer id after `after` (keyset), so blocked payers never stall a batch. */
  unfinished(livemode: boolean, limit: number, after: string | null): Promise<WalletMigration[]>;
};

export type OwnedApp = { publicClientId: string; onOpenMeter: boolean };

export type WalletMigrationDeps = {
  now: () => Date;
  quietMs: number;
  /** The platform default app while it is on the clearinghouse, else null. */
  builderApp: () => Promise<BuilderAccountApp | null>;
  livemode: (appId: string) => Promise<boolean | null>;
  /** The apps the payer owns, other than the default app. */
  ownedApps: (payerId: string, app: BuilderAccountApp) => Promise<OwnedApp[]>;
  readWallet: OwnerWalletReader;
  starterCredit: (payerId: string, trialUsdMicros: bigint) => Promise<bigint>;
  /** Make the payer's builder account unless they have one; answers whether it is active. */
  ensureAccount: (app: BuilderAccountApp, payerId: string) => Promise<boolean>;
  move: (input: { payerId: string; amountUsdMicros: bigint; migrationId: string }) => Promise<void>;
  /** Draw the starter credit; answers the amount of the entry, which an earlier draw may have set. */
  drawStarter: (payerId: string, amountUsdMicros: bigint) => Promise<{ amountUsdMicros: bigint }>;
  /** Draw a moved wallet's free credit from promo, once per migration row. */
  drawFree: (input: { payerId: string; amountUsdMicros: bigint; migrationId: string }) => Promise<unknown>;
  store: WalletMigrationStore;
  newId: () => string;
};

export type WalletMigrationResult =
  | {
      status: "blocked";
      reason: "not_on_clearinghouse" | "no_plane" | "apps_on_openmeter" | "moving_on_other_plane";
      apps?: string[];
    }
  /**
   * A dry run: what would move now. Nothing was written. `appsOnOpenMeter` lists the payer's apps that must
   * move first; an applied move is blocked until it is empty.
   */
  | { status: "preview"; wallet: OwnerWalletReading; starterUsdMicros: bigint | null; appsOnOpenMeter: string[] }
  | { status: "waiting"; reason: "quiet_period" | "credit_pending" | "promo_short"; until: Date | null }
  /** OpenMeter has no wallet for the payer: nothing moved, and their row is gone. */
  | { status: "no_wallet" }
  /** Not done yet, for a reason that may pass: call again. */
  | { status: "retry"; detail: string }
  | { status: "needs_operator"; migration: WalletMigration }
  | { status: "completed"; migration: WalletMigration };

type Context = { app: BuilderAccountApp; livemode: boolean; meterClientIds: string[]; appsOnOpenMeter: string[] };

async function preflight(payerId: string, deps: WalletMigrationDeps): Promise<Context | WalletMigrationResult> {
  const app = await deps.builderApp();
  if (!app) return { status: "blocked", reason: "not_on_clearinghouse" };
  const livemode = await deps.livemode(app.developerAppId);
  if (livemode === null) return { status: "blocked", reason: "no_plane" };
  const owned = await deps.ownedApps(payerId, app);
  return {
    app,
    livemode,
    meterClientIds: [app.publicClientId, ...owned.map((o) => o.publicClientId)],
    appsOnOpenMeter: owned.filter((o) => o.onOpenMeter).map((o) => o.publicClientId),
  };
}

/** Why a read wallet must not be moved automatically, or null when it may. */
function operatorReason(wallet: Extract<OwnerWalletReading, { kind: "read" }>): string | null {
  if (wallet.plan === "paid") return "owner_paid: the payer is on Owner Paid; settle its invoices first";
  if (wallet.balanceUsdMicros < 0n) return `negative_balance: the wallet owes ${-wallet.balanceUsdMicros} USD micros`;
  return null;
}

type Step = { row: WalletMigration } | { result: WalletMigrationResult };

async function needsOperator(row: WalletMigration, reason: string, deps: WalletMigrationDeps): Promise<WalletMigrationResult> {
  return { status: "needs_operator", migration: await deps.store.finish(row.id, "needs_operator", reason, deps.now()) };
}

async function snapshot(row: WalletMigration, ctx: Context, deps: WalletMigrationDeps): Promise<Step> {
  const wallet = await deps.readWallet({ payerId: row.payerId, meterClientIds: ctx.meterClientIds });
  if (wallet.kind === "unreadable") {
    await deps.store.noteError(row.id, `wallet unreadable: ${wallet.detail}`);
    return { result: { status: "retry", detail: wallet.detail } };
  }
  if (wallet.kind === "none") {
    await deps.store.release(row.id);
    return { result: { status: "no_wallet" } };
  }
  if (wallet.pendingUsdMicros > 0n) {
    return { result: { status: "waiting", reason: "credit_pending", until: null } };
  }
  const refusal = operatorReason(wallet);
  if (refusal) return { result: await needsOperator(row, refusal, deps) };
  const figures: WalletSnapshot = {
    paidUsdMicros: wallet.paidUsdMicros,
    freeUsdMicros: wallet.freeUsdMicros,
    trialUsdMicros: wallet.trialUsdMicros,
    starterUsdMicros: await deps.starterCredit(row.payerId, wallet.trialUsdMicros),
  };
  return { row: await deps.store.snapshot(row.id, figures, deps.now()) };
}

async function credit(row: WalletMigration, ctx: Context, deps: WalletMigrationDeps): Promise<Step> {
  if (!(await deps.ensureAccount(ctx.app, row.payerId))) {
    return { result: await needsOperator(row, "account_suspended: the payer's builder account is suspended", deps) };
  }
  try {
    const paid = row.paidUsdMicros ?? 0n;
    if (paid > 0n) await deps.move({ payerId: row.payerId, amountUsdMicros: paid, migrationId: row.id });
    const free = row.freeUsdMicros ?? 0n;
    if (free > 0n) await deps.drawFree({ payerId: row.payerId, amountUsdMicros: free, migrationId: row.id });
    const starter = row.starterUsdMicros ?? 0n;
    if (starter > 0n) {
      const drawn = await deps.drawStarter(row.payerId, starter);
      if (drawn.amountUsdMicros !== starter) return { row: await deps.store.recordStarter(row.id, drawn.amountUsdMicros) };
    }
    return { row };
  } catch (err) {
    if (!(err instanceof PlatformGrantError)) throw err;
    if (err.code === "refused" || err.code === "key_reused") return { result: await needsOperator(row, err.message, deps) };
    await deps.store.noteError(row.id, err.message);
    if (err.code === "insufficient_promo") return { result: { status: "waiting", reason: "promo_short", until: null } };
    return { result: { status: "retry", detail: err.message } };
  }
}

/** Read the wallet again: its credit must be what was frozen, with nothing still arriving. */
async function check(row: WalletMigration, ctx: Context, deps: WalletMigrationDeps): Promise<WalletMigrationResult> {
  const wallet = await deps.readWallet({ payerId: row.payerId, meterClientIds: ctx.meterClientIds });
  if (wallet.kind === "unreadable") {
    await deps.store.noteError(row.id, `wallet unreadable: ${wallet.detail}`);
    return { status: "retry", detail: wallet.detail };
  }
  const now = wallet.kind === "read" ? wallet : { paidUsdMicros: 0n, freeUsdMicros: 0n, pendingUsdMicros: 0n };
  if (now.paidUsdMicros !== row.paidUsdMicros || now.freeUsdMicros !== row.freeUsdMicros || now.pendingUsdMicros > 0n) {
    return needsOperator(
      row,
      `wallet_changed: ${row.paidUsdMicros} paid and ${row.freeUsdMicros} free USD micros were moved, the wallet now ` +
        `holds ${now.paidUsdMicros} paid and ${now.freeUsdMicros} free (${now.pendingUsdMicros} pending)`,
      deps,
    );
  }
  return { status: "completed", migration: await deps.store.finish(row.id, "completed", null, deps.now()) };
}

/** A move started on the other plane: the same wallet, which is moved once. */
function startedElsewhere(row: WalletMigration | null): boolean {
  return row !== null && (row.quiescedAt !== null || row.status !== "enrolled");
}

/**
 * Move the payer's wallet, as far as it can go now. A dry run (`apply: false`) reads the wallet and
 * answers what would move, writing nothing anywhere. Call again on `waiting` and `retry`.
 */
export async function migrateOwnerWallet(
  payerId: string,
  options: { apply: boolean; adminId: string | null },
  deps: WalletMigrationDeps = defaultWalletMigrationDeps,
): Promise<WalletMigrationResult> {
  const ctx = await preflight(payerId, deps);
  if ("status" in ctx) return ctx;
  if (startedElsewhere(await deps.store.find(payerId, !ctx.livemode))) {
    return { status: "blocked", reason: "moving_on_other_plane" };
  }
  const existing = await deps.store.find(payerId, ctx.livemode);
  if (existing?.status === "completed") return { status: "completed", migration: existing };
  if (existing?.status === "needs_operator") return { status: "needs_operator", migration: existing };

  if (!options.apply) {
    const wallet = await deps.readWallet({ payerId, meterClientIds: ctx.meterClientIds });
    const starterUsdMicros = wallet.kind === "read" ? await deps.starterCredit(payerId, wallet.trialUsdMicros) : null;
    return { status: "preview", wallet, starterUsdMicros, appsOnOpenMeter: ctx.appsOnOpenMeter };
  }
  if (ctx.appsOnOpenMeter.length > 0) return { status: "blocked", reason: "apps_on_openmeter", apps: ctx.appsOnOpenMeter };

  let row = existing ?? (await deps.store.open({ id: deps.newId(), payerId, livemode: ctx.livemode, createdBy: options.adminId }));
  if (!row.quiescedAt) row = await deps.store.markQuiesced(row.id, deps.now());
  const quietUntil = new Date((row.quiescedAt ?? deps.now()).getTime() + deps.quietMs);
  if (deps.now() < quietUntil) return { status: "waiting", reason: "quiet_period", until: quietUntil };

  if (row.status === "enrolled") {
    const step = await snapshot(row, ctx, deps);
    if ("result" in step) return step.result;
    row = step.row;
  }
  const credited = await credit(row, ctx, deps);
  if ("result" in credited) return credited.result;
  return check(credited.row, ctx, deps);
}

/**
 * Enrol every payer at the default app's flip: from then on their starter credit is decided by their
 * wallet's migration, not granted on first use (starter-credit.ts).
 */
export async function enrolOwnerWallets(
  adminId: string | null,
  deps: WalletMigrationDeps = defaultWalletMigrationDeps,
): Promise<{ status: "enrolled"; count: number } | Extract<WalletMigrationResult, { status: "blocked" }>> {
  const app = await deps.builderApp();
  if (!app) return { status: "blocked", reason: "not_on_clearinghouse" };
  const livemode = await deps.livemode(app.developerAppId);
  if (livemode === null) return { status: "blocked", reason: "no_plane" };
  return { status: "enrolled", count: await deps.store.enrolAll(app, livemode, adminId) };
}

export type WalletMigrationBatch = {
  results: { payerId: string; result: WalletMigrationResult }[];
  /** Pass as `after` for the next page; null after the last one. */
  next: string | null;
};

/**
 * Move a page of unfinished wallets, by payer id, each as far as it can go now. Page through with `next`;
 * start again from the beginning after the quiet period.
 */
export async function migrateUnfinishedOwnerWallets(
  input: { limit: number; after: string | null; adminId: string | null },
  deps: WalletMigrationDeps = defaultWalletMigrationDeps,
): Promise<WalletMigrationBatch> {
  const app = await deps.builderApp();
  const livemode = app ? await deps.livemode(app.developerAppId) : null;
  if (livemode === null) return { results: [], next: null };
  const rows = await deps.store.unfinished(livemode, input.limit, input.after);
  const results: WalletMigrationBatch["results"] = [];
  for (const row of rows) {
    let result: WalletMigrationResult;
    try {
      result = await migrateOwnerWallet(row.payerId, { apply: true, adminId: input.adminId }, deps);
    } catch (err) {
      // One payer's failure must not stop the page; theirs is retried on the next pass.
      result = { status: "retry", detail: err instanceof Error ? err.message : String(err) };
    }
    results.push({ payerId: row.payerId, result });
  }
  return { results, next: rows.length === input.limit ? (rows.at(-1)?.payerId ?? null) : null };
}

type Row = typeof ownerWalletMigrations.$inferSelect;

function migrationOf(row: Row): WalletMigration {
  return {
    id: row.id,
    payerId: row.payerId,
    livemode: row.livemode,
    status: row.status,
    quiescedAt: row.quiescedAt,
    paidUsdMicros: row.paidUsdMicros,
    freeUsdMicros: row.freeUsdMicros,
    trialUsdMicros: row.trialUsdMicros,
    starterUsdMicros: row.starterUsdMicros,
    lastError: row.lastError,
  };
}

async function byId(id: string): Promise<WalletMigration> {
  const [row] = await db.select().from(ownerWalletMigrations).where(eq(ownerWalletMigrations.id, id)).limit(1);
  if (!row) throw new Error(`Owner wallet migration ${id} vanished`);
  return migrationOf(row);
}

export const drizzleWalletMigrationStore: WalletMigrationStore = {
  find: async (payerId, livemode) => {
    const [row] = await db
      .select()
      .from(ownerWalletMigrations)
      .where(and(eq(ownerWalletMigrations.payerId, payerId), eq(ownerWalletMigrations.livemode, livemode)))
      .limit(1);
    return row ? migrationOf(row) : null;
  },

  open: async ({ id, payerId, livemode, createdBy }) => {
    await db
      .insert(ownerWalletMigrations)
      .values({ id, payerId, livemode, status: "enrolled", createdBy })
      .onConflictDoNothing({ target: [ownerWalletMigrations.payerId, ownerWalletMigrations.livemode] });
    const found = await drizzleWalletMigrationStore.find(payerId, livemode);
    if (!found) throw new Error("Owner wallet migration vanished after a conflicting insert");
    return found;
  },

  markQuiesced: async (id, at) => {
    await db
      .update(ownerWalletMigrations)
      .set({ quiescedAt: at, updatedAt: at })
      .where(and(eq(ownerWalletMigrations.id, id), sql`${ownerWalletMigrations.quiescedAt} is null`));
    return byId(id);
  },

  snapshot: async (id, figures, at) => {
    await db
      .update(ownerWalletMigrations)
      .set({ ...figures, status: "snapshotted", snapshottedAt: at, lastError: null, updatedAt: at })
      .where(and(eq(ownerWalletMigrations.id, id), eq(ownerWalletMigrations.status, "enrolled")));
    return byId(id);
  },

  recordStarter: async (id, amountUsdMicros) => {
    await db
      .update(ownerWalletMigrations)
      .set({ starterUsdMicros: amountUsdMicros, updatedAt: new Date() })
      .where(eq(ownerWalletMigrations.id, id));
    return byId(id);
  },

  release: async (id) => {
    await db
      .delete(ownerWalletMigrations)
      .where(and(eq(ownerWalletMigrations.id, id), eq(ownerWalletMigrations.status, "enrolled")));
  },

  finish: async (id, status, lastError, at) => {
    await db
      .update(ownerWalletMigrations)
      .set({ status, lastError, completedAt: status === "completed" ? at : null, updatedAt: at })
      .where(and(eq(ownerWalletMigrations.id, id), inArray(ownerWalletMigrations.status, ["enrolled", "snapshotted"])));
    return byId(id);
  },

  noteError: async (id, lastError) => {
    await db.update(ownerWalletMigrations).set({ lastError, updatedAt: new Date() }).where(eq(ownerWalletMigrations.id, id));
  },

  enrolAll: async (app, livemode, createdBy) => {
    const payers = sql`(select ${users.id} as payer_id from ${users}
      union select ${appUsers.externalUserId} from ${appUsers} where ${appUsers.clientId} = ${app.developerAppId})`;
    const result = await db.execute(sql`
      insert into ${ownerWalletMigrations} (id, payer_id, livemode, status, created_by)
      select gen_random_uuid()::text, payers.payer_id, ${livemode}, 'enrolled', ${createdBy}
      from ${payers} as payers
      on conflict (payer_id, livemode) do nothing
      returning id`);
    return result.length;
  },

  unfinished: async (livemode, limit, after) =>
    (
      await db
        .select()
        .from(ownerWalletMigrations)
        .where(
          and(
            eq(ownerWalletMigrations.livemode, livemode),
            inArray(ownerWalletMigrations.status, ["enrolled", "snapshotted"]),
            after === null ? undefined : gt(ownerWalletMigrations.payerId, after),
          ),
        )
        .orderBy(asc(ownerWalletMigrations.payerId))
        .limit(limit)
    ).map(migrationOf),
};

async function ownedApps(payerId: string, app: BuilderAccountApp): Promise<OwnedApp[]> {
  const rows = await db
    .select({ publicClientId: oidcClients.clientId, authority: developerApps.balanceAuthority })
    .from(developerApps)
    .innerJoin(oidcClients, eq(oidcClients.id, developerApps.oidcClientId))
    .where(and(eq(developerApps.ownerId, payerId), ne(developerApps.id, app.developerAppId)));
  return rows.map((row) => ({ publicClientId: row.publicClientId, onOpenMeter: row.authority !== "m4" }));
}

export const defaultWalletMigrationDeps: WalletMigrationDeps = {
  now: () => new Date(),
  quietMs: DEFAULT_QUIET_MS,
  builderApp: clearinghouseBuilderAccountApp,
  livemode: loadAppLivemode,
  ownedApps,
  readWallet: readOwnerWallet,
  starterCredit: (payerId, trialUsdMicros) => migrationStarterCredit(payerId, trialUsdMicros),
  ensureAccount: ensureBuilderAccount,
  move: (input) => moveIntoBuilderAccount(input),
  drawStarter: (payerId, amountUsdMicros) => drawPlatformPromo({ kind: "starter", payerId, amountUsdMicros }),
  drawFree: (input) => drawPlatformPromo({ kind: "migration", ...input }),
  store: drizzleWalletMigrationStore,
  newId: randomUUID,
};
