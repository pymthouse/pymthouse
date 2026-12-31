/**
 * Payment history (docs/design-management-ui.md §5.2): a read model over the prepaid receipts, newest first.
 *
 * It shows captured payments, not net: a refund made in the Stripe dashboard is not recorded anywhere and
 * does not appear here.
 */
import { and, desc, eq, sql, type SQL } from "drizzle-orm";

import { db } from "@/db/index";
import { clearinghousePrepaidReceipts as receipts } from "@/db/schema";
import type { PrepaidPurpose, ReceiptState } from "@/lib/clearinghouse/receipts";

/** One captured payment, with amounts as strings so it crosses to a page unchanged. */
export type PaymentHistoryEntry = {
  /** The plane of the payment itself; a sandbox grant is funded by a live payment. */
  livemode: boolean;
  stripeAccountId: string;
  paymentIntentId: string;
  clientId: string;
  payerId: string;
  purpose: PrepaidPurpose;
  tenantId: string;
  actorId: string | null;
  amountUsdMicros: string;
  state: ReceiptState;
  lastError: string | null;
  createdAt: Date;
  completedAt: Date | null;
};

export const HISTORY_DEFAULT_PAGE_SIZE = 25;
export const HISTORY_MAX_PAGE_SIZE = 100;

export type HistoryPage = { page: number; pageSize: number };
export type PaymentHistory = { items: PaymentHistoryEntry[]; total: number } & HistoryPage;

async function receiptsWhere(filter: SQL | undefined, page: HistoryPage): Promise<PaymentHistory> {
  const [rows, [counted]] = await Promise.all([
    db
      .select()
      .from(receipts)
      .where(filter)
      // The payment's id breaks a tie in time, so pages do not overlap.
      .orderBy(desc(receipts.createdAt), desc(receipts.paymentIntentId))
      .limit(page.pageSize)
      .offset((page.page - 1) * page.pageSize),
    db.select({ total: sql<number>`count(*)::int` }).from(receipts).where(filter),
  ]);
  return {
    items: rows.map((row) => ({
      livemode: row.livemode,
      stripeAccountId: row.stripeAccountId,
      paymentIntentId: row.paymentIntentId,
      clientId: row.clientId,
      payerId: row.payerId,
      purpose: row.purpose as PrepaidPurpose,
      tenantId: row.tenantId,
      actorId: row.actorId,
      amountUsdMicros: row.amountUsdMicros.toString(),
      state: row.state as ReceiptState,
      lastError: row.lastError,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
    })),
    total: counted?.total ?? 0,
    ...page,
  };
}

/**
 * The payments that funded one tenant. A receipt names the tenant it funds, so a live payment that funds
 * a sandbox grant is in the sandbox tenant's history.
 */
export function listTenantPayments(tenantId: string, page: HistoryPage): Promise<PaymentHistory> {
  return receiptsWhere(eq(receipts.tenantId, tenantId), page);
}

/**
 * One payer's payments in one app. `payerId` is the app's own id for its user, so it means a person only
 * together with the app's client id (docs/adr-app-tenants.md).
 */
export function listPayerPayments(clientId: string, payerId: string, page: HistoryPage): Promise<PaymentHistory> {
  return receiptsWhere(and(eq(receipts.clientId, clientId), eq(receipts.payerId, payerId)), page);
}
