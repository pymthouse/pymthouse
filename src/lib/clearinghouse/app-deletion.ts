/**
 * What deleting a developer app does to its clearinghouse records.
 *
 * Payment routes go with the app. A receipt that has not completed is money
 * captured but not yet fully funded in M4, or parked for an operator, so
 * deleting the app would orphan it: deletion is refused until each one
 * completes or an operator settles it. Completed receipts are deleted with the
 * app, like its transactions. Stripe keeps the payment and M4's ledger keeps
 * the operation refs.
 */
import { and, eq, ne } from "drizzle-orm";

import type { db } from "@/db/index";
import {
  clearinghousePaymentRoutes as routes,
  clearinghousePrepaidReceipts as receipts,
} from "@/db/schema";

type DeletionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class AppHasUnsettledPrepaidPayments extends Error {
  readonly code = "unsettled_prepaid_payments";
}

/** Run inside the app deletion transaction, before the app row is deleted. */
export async function deleteAppClearinghouseRecords(tx: DeletionTx, appId: string): Promise<void> {
  const [unsettled] = await tx
    .select({ paymentIntentId: receipts.paymentIntentId, state: receipts.state })
    .from(receipts)
    .where(and(eq(receipts.appId, appId), ne(receipts.state, "completed")))
    .limit(1);
  if (unsettled) {
    throw new AppHasUnsettledPrepaidPayments(
      `This app has a prepaid payment that is not settled yet (${unsettled.paymentIntentId}, ${unsettled.state}). ` +
        "It can be deleted once every prepaid payment has completed or an operator has settled it.",
    );
  }
  await tx.delete(receipts).where(eq(receipts.appId, appId));
  await tx.delete(routes).where(eq(routes.appId, appId));
}
