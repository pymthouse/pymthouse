/**
 * The platform promo ledger (migration 0059): what the admin funded into the platform default app's
 * grant from the platform's own money, and what was drawn from it into builders' allocations.
 *
 * Promo available on a plane is funded (applied) minus drawn (pending or applied). A draw is reserved
 * under the plane's advisory lock before the clearinghouse is asked, so promo never exceeds what was
 * funded: a payer's own top-up passes through the same unallotted balance and is never spent on promo.
 */
import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { platformPromoLedger } from "@/db/schema";

export type PromoKind = "fund" | "starter" | "credit" | "migration";
export type PromoStatus = "pending" | "applied" | "failed";

export type PromoEntry = {
  id: string;
  livemode: boolean;
  kind: PromoKind;
  /** The default-app user a draw credits; null for a fund. */
  payerId: string | null;
  amountUsdMicros: bigint;
  operationRef: string;
  status: PromoStatus;
  note: string | null;
  createdBy: string | null;
  lastError: string | null;
  createdAt: Date;
};

export type NewPromoEntry = Pick<PromoEntry, "id" | "livemode" | "kind" | "payerId" | "amountUsdMicros" | "operationRef" | "note" | "createdBy">;

export type PromoTotals = {
  fundedUsdMicros: bigint;
  /** Pending and applied draws. */
  drawnUsdMicros: bigint;
  availableUsdMicros: bigint;
  pendingCount: number;
};

export type Reservation = { kind: "reserved"; entry: PromoEntry } | { kind: "insufficient"; availableUsdMicros: bigint };

export type PromoLedger = {
  /** Record a fund, or answer the entry already recorded with its operation ref. */
  openFund(entry: NewPromoEntry): Promise<PromoEntry>;
  /**
   * Reserve a draw unless the plane's promo is short. An entry already recorded with the operation
   * ref is answered as it is; a failed one is reserved again.
   */
  reserveDraw(entry: NewPromoEntry): Promise<Reservation>;
  settle(id: string, status: Exclude<PromoStatus, "pending">, lastError: string | null): Promise<void>;
  totals(livemode: boolean): Promise<PromoTotals>;
  /** Entries still pending (oldest first): M4 did not confirm them yet. */
  pending(limit: number): Promise<PromoEntry[]>;
};

type Row = typeof platformPromoLedger.$inferSelect;

function entryOf(row: Row): PromoEntry {
  return {
    id: row.id,
    livemode: row.livemode,
    kind: row.kind,
    payerId: row.payerId,
    amountUsdMicros: row.amountUsdMicros,
    operationRef: row.operationRef,
    status: row.status,
    note: row.note,
    createdBy: row.createdBy,
    lastError: row.lastError,
    createdAt: row.createdAt,
  };
}

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;

async function byRef(tx: Executor, operationRef: string): Promise<PromoEntry | null> {
  const [row] = await tx.select().from(platformPromoLedger).where(eq(platformPromoLedger.operationRef, operationRef)).limit(1);
  return row ? entryOf(row) : null;
}

async function totalsWith(tx: Executor, livemode: boolean): Promise<PromoTotals> {
  const [row] = await tx
    .select({
      funded: sql<string>`coalesce(sum(${platformPromoLedger.amountUsdMicros}) filter (where ${platformPromoLedger.kind} = 'fund' and ${platformPromoLedger.status} = 'applied'), 0)`,
      drawn: sql<string>`coalesce(sum(${platformPromoLedger.amountUsdMicros}) filter (where ${platformPromoLedger.kind} <> 'fund' and ${platformPromoLedger.status} <> 'failed'), 0)`,
      pending: sql<string>`count(*) filter (where ${platformPromoLedger.status} = 'pending')`,
    })
    .from(platformPromoLedger)
    .where(eq(platformPromoLedger.livemode, livemode));
  const fundedUsdMicros = BigInt(row?.funded ?? "0");
  const drawnUsdMicros = BigInt(row?.drawn ?? "0");
  return {
    fundedUsdMicros,
    drawnUsdMicros,
    availableUsdMicros: fundedUsdMicros - drawnUsdMicros,
    pendingCount: Number(row?.pending ?? 0),
  };
}

async function insertPending(tx: Executor, entry: NewPromoEntry): Promise<PromoEntry> {
  const [row] = await tx
    .insert(platformPromoLedger)
    .values({ ...entry, status: "pending" })
    .onConflictDoNothing({ target: platformPromoLedger.operationRef })
    .returning();
  if (row) return entryOf(row);
  const existing = await byRef(tx, entry.operationRef);
  if (!existing) throw new Error("platform promo entry vanished after a conflicting insert");
  return existing;
}

export const drizzlePromoLedger: PromoLedger = {
  openFund: (entry) => insertPending(db, entry),

  reserveDraw: async (entry) => {
    // A draw already recorded (a starter credit asked for again) answers without taking the lock.
    const recorded = await byRef(db, entry.operationRef);
    if (recorded && recorded.status !== "failed") return { kind: "reserved", entry: recorded };
    return db.transaction(async (tx) => {
      // One reservation at a time per plane, so two draws cannot both spend the last of the promo.
      const lockKey = `platform-promo:${entry.livemode}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
      const existing = await byRef(tx, entry.operationRef);
      if (existing && existing.status !== "failed") return { kind: "reserved", entry: existing };
      const { availableUsdMicros } = await totalsWith(tx, entry.livemode);
      if (availableUsdMicros < entry.amountUsdMicros) return { kind: "insufficient", availableUsdMicros };
      if (!existing) return { kind: "reserved", entry: await insertPending(tx, entry) };
      const [row] = await tx
        .update(platformPromoLedger)
        .set({ status: "pending", amountUsdMicros: entry.amountUsdMicros, lastError: null, updatedAt: new Date() })
        .where(eq(platformPromoLedger.id, existing.id))
        .returning();
      return { kind: "reserved", entry: entryOf(row) };
    });
  },

  settle: async (id, status, lastError) => {
    await db
      .update(platformPromoLedger)
      .set({ status, lastError, updatedAt: new Date() })
      .where(and(eq(platformPromoLedger.id, id), eq(platformPromoLedger.status, "pending")));
  },

  totals: (livemode) => totalsWith(db, livemode),

  pending: async (limit) =>
    (
      await db
        .select()
        .from(platformPromoLedger)
        .where(eq(platformPromoLedger.status, "pending"))
        .orderBy(asc(platformPromoLedger.createdAt))
        .limit(limit)
    ).map(entryOf),
};
