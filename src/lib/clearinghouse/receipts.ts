/**
 * Durable prepaid receipts: the saga's state, one row per captured payment,
 * keyed by (livemode, accountRef, paymentRef). For Stripe those are the account
 * that took the payment and its PaymentIntent.
 *
 * The saga talks to a {@link ReceiptStore} port; {@link drizzleReceiptStore}
 * is the Postgres implementation. Safety does not depend on the lease:
 * inserts are insert-on-conflict, transitions are `UPDATE … WHERE state = from`,
 * and every M4 leg is idempotent by operation ref. The lease only keeps two
 * workers from calling M4 for one receipt at the same time.
 */
import { and, eq, inArray, isNull, lt, lte, or } from "drizzle-orm";

import { db } from "@/db/index";
import { clearinghousePrepaidReceipts as receipts } from "@/db/schema";

/**
 * `sandbox_grant_funding`: an owner's live payment for their app's sandbox grant (docs/adr-app-tenants.md,
 * "Money"), the one payment that funds a plane other than its own.
 */
export type PrepaidPurpose = "end_user_prepaid" | "developer_grant_funding" | "sandbox_grant_funding";

/** The plane of the tenant a payment funds: its own Stripe plane, except an owner's sandbox funding. */
export function fundedLivemode(payment: { purpose: PrepaidPurpose; livemode: boolean }): boolean {
  return payment.purpose === "sandbox_grant_funding" ? false : payment.livemode;
}
export type ReceiptState =
  | "received"
  | "grant_applied"
  | "completed"
  | "retry_due"
  | "needs_operator"
  | "held";

/** States reconcile and the webhook may still advance. */
export const ACTIVE_RECEIPT_STATES: readonly ReceiptState[] = ["received", "grant_applied", "retry_due"];

/** Stripe account scope for payments taken on the platform account itself. */
export const PLATFORM_STRIPE_ACCOUNT = "platform";

/** What carried a payment: Stripe, or a USDC transfer from the payer's wallet to the collector's. */
export type PrepaidProvider = "stripe" | "usdc";

export type ReceiptKey = {
  livemode: boolean;
  /** Who took the payment. Stripe: `acct_…`, or {@link PLATFORM_STRIPE_ACCOUNT}. USDC: the collector's address. */
  accountRef: string;
  /** The payment's id with its provider. Stripe: the PaymentIntent, `pi_…`. USDC: the authorization nonce. */
  paymentRef: string;
};

/**
 * Hold reason for a payment whose app no longer exists. It is recorded, never
 * funded automatically, and an operator refunds it or funds it by hand.
 */
export const APP_DELETED_HOLD = "app_deleted";

/** What a verified payment asks M4 to fund. Ids are pinned at payment creation. */
export type PrepaidPayment = ReceiptKey & {
  provider: PrepaidProvider;
  /** `developer_apps.id`; null when the app no longer exists (see {@link APP_DELETED_HOLD}). */
  appId: string | null;
  clientId: string;
  /** External user id, or `owner:<users.id>` for an owner wallet. */
  payerId: string;
  purpose: PrepaidPurpose;
  tenantId: string;
  actorId: string | null;
  allocationId: string | null;
  amountUsdMicros: bigint;
};

export type PrepaidReceipt = PrepaidPayment & {
  state: ReceiptState;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: Date | null;
  leaseExpiresAt: Date | null;
  grantAppliedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ReceiptPatch = Partial<
  Pick<
    PrepaidReceipt,
    "state" | "attempts" | "lastError" | "nextAttemptAt" | "leaseExpiresAt" | "grantAppliedAt" | "completedAt"
  >
>;

/**
 * What a transition expects the row to still be: in this state under this
 * lease. The lease is the fencing token, so a worker whose lease expired and
 * was taken by another cannot overwrite that worker's progress or clear its
 * lease. A parked receipt (no lease) expects `leaseExpiresAt: null`.
 */
export type ReceiptFence = { state: ReceiptState; leaseExpiresAt: Date | null };

export function fenceOf(receipt: PrepaidReceipt): ReceiptFence {
  return { state: receipt.state, leaseExpiresAt: receipt.leaseExpiresAt };
}

export type ReceiptStore = {
  get(key: ReceiptKey): Promise<PrepaidReceipt | null>;
  /** Insert unless the key exists; always returns the stored row. */
  open(
    payment: PrepaidPayment,
    initial: { state: "received" | "held"; lastError: string | null; nextAttemptAt: Date | null; now: Date },
  ): Promise<PrepaidReceipt>;
  /** Lease an active receipt whose lease is free. Null when terminal or leased. */
  claim(key: ReceiptKey, now: Date, leaseUntil: Date): Promise<PrepaidReceipt | null>;
  /** Apply `patch` only while the row still matches `expected`. Null when it moved or changed hands. */
  transition(key: ReceiptKey, expected: ReceiptFence, patch: ReceiptPatch, now: Date): Promise<PrepaidReceipt | null>;
  /** Lease up to `limit` due receipts (FOR UPDATE SKIP LOCKED). */
  leaseDue(now: Date, leaseUntil: Date, limit: number): Promise<PrepaidReceipt[]>;
};

export function receiptKey(value: ReceiptKey): ReceiptKey {
  return {
    livemode: value.livemode,
    accountRef: value.accountRef,
    paymentRef: value.paymentRef,
  };
}

/** True when a replayed payment asks for exactly what the receipt recorded. */
export function samePayment(a: PrepaidPayment, b: PrepaidPayment): boolean {
  return (
    a.livemode === b.livemode &&
    a.provider === b.provider &&
    a.accountRef === b.accountRef &&
    a.paymentRef === b.paymentRef &&
    a.appId === b.appId &&
    a.clientId === b.clientId &&
    a.payerId === b.payerId &&
    a.purpose === b.purpose &&
    a.tenantId === b.tenantId &&
    a.actorId === b.actorId &&
    a.allocationId === b.allocationId &&
    a.amountUsdMicros === b.amountUsdMicros
  );
}

type Row = typeof receipts.$inferSelect;

function fromRow(row: Row): PrepaidReceipt {
  return {
    ...row,
    provider: row.provider as PrepaidProvider,
    purpose: row.purpose as PrepaidPurpose,
    state: row.state as ReceiptState,
  };
}

function byKey(key: ReceiptKey) {
  return and(
    eq(receipts.livemode, key.livemode),
    eq(receipts.accountRef, key.accountRef),
    eq(receipts.paymentRef, key.paymentRef),
  );
}

function leaseFree(now: Date) {
  return or(isNull(receipts.leaseExpiresAt), lt(receipts.leaseExpiresAt, now));
}

export const drizzleReceiptStore: ReceiptStore = {
  async get(key) {
    const [row] = await db.select().from(receipts).where(byKey(key)).limit(1);
    return row ? fromRow(row) : null;
  },

  async open(payment, initial) {
    await db
      .insert(receipts)
      .values({
        ...payment,
        currency: "USD",
        state: initial.state,
        lastError: initial.lastError,
        nextAttemptAt: initial.nextAttemptAt,
        createdAt: initial.now,
        updatedAt: initial.now,
      })
      .onConflictDoNothing();
    const stored = await drizzleReceiptStore.get(payment);
    if (!stored) {
      throw new Error("Prepaid receipt insert was not readable");
    }
    return stored;
  },

  async claim(key, now, leaseUntil) {
    const [row] = await db
      .update(receipts)
      .set({ leaseExpiresAt: leaseUntil, updatedAt: now })
      .where(and(byKey(key), inArray(receipts.state, [...ACTIVE_RECEIPT_STATES]), leaseFree(now)))
      .returning();
    return row ? fromRow(row) : null;
  },

  async transition(key, expected, patch, now) {
    const lease = expected.leaseExpiresAt
      ? eq(receipts.leaseExpiresAt, expected.leaseExpiresAt)
      : isNull(receipts.leaseExpiresAt);
    const [row] = await db
      .update(receipts)
      .set({ ...patch, updatedAt: now })
      .where(and(byKey(key), eq(receipts.state, expected.state), lease))
      .returning();
    return row ? fromRow(row) : null;
  },

  async leaseDue(now, leaseUntil, limit) {
    return db.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(receipts)
        .where(
          and(
            inArray(receipts.state, [...ACTIVE_RECEIPT_STATES]),
            lte(receipts.nextAttemptAt, now),
            leaseFree(now),
          ),
        )
        .orderBy(receipts.nextAttemptAt)
        .limit(limit)
        .for("update", { skipLocked: true });
      const leased: PrepaidReceipt[] = [];
      for (const row of due) {
        const [updated] = await tx
          .update(receipts)
          .set({ leaseExpiresAt: leaseUntil, updatedAt: now })
          .where(byKey(row))
          .returning();
        if (updated) leased.push(fromRow(updated));
      }
      return leased;
    });
  },
};
