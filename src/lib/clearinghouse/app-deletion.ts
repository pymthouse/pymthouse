/**
 * What deleting a developer app does to its clearinghouse records.
 *
 * Payment routes go with the app. A receipt that has not completed is money
 * captured but not yet fully funded in M4, or parked for an operator, so
 * deletion is refused until each one completes or an operator settles it.
 * The app's tenant is its grant (docs/adr-app-tenants.md), which may hold its
 * users' money: deletion is refused while the app has one, until an operator
 * has closed it and unbound it (scripts/clearinghouse-bind-app-tenant.ts).
 * Receipts are never deleted: the foreign key clears their app_id, and they
 * stay as payment history. A payment that arrives after the app is gone is
 * recorded as a held receipt with no app (see the Stripe webhook).
 *
 * The app row is locked first. A webhook inserting a receipt holds a key-share
 * lock on that row for its foreign key, so the check below waits for any
 * insert in flight and sees it, and later inserts wait for the deletion.
 */
import { and, eq, ne } from "drizzle-orm";

import type { db } from "@/db/index";
import {
  appClearinghouseTenants,
  clearinghousePaymentRoutes as routes,
  clearinghousePrepaidReceipts as receipts,
  developerApps,
} from "@/db/schema";

type DeletionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class AppHasUnsettledPrepaidPayments extends Error {
  readonly code = "unsettled_prepaid_payments";
}

export class AppHoldsClearinghouseTenant extends Error {
  readonly code = "clearinghouse_tenant_held";
}

/** Run inside the app deletion transaction, before the app row is deleted. */
export async function deleteAppClearinghouseRecords(tx: DeletionTx, appId: string): Promise<void> {
  await tx.select({ id: developerApps.id }).from(developerApps).where(eq(developerApps.id, appId)).for("update");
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
  const [tenant] = await tx
    .select({ livemode: appClearinghouseTenants.livemode })
    .from(appClearinghouseTenants)
    .where(eq(appClearinghouseTenants.appId, appId))
    .limit(1);
  if (tenant) {
    throw new AppHoldsClearinghouseTenant(
      `This app has its own clearinghouse grant (${tenant.livemode ? "live" : "sandbox"}), which may hold its users' ` +
        "money. It can be deleted once an operator has closed the grant.",
    );
  }
  await tx.delete(routes).where(eq(routes.appId, appId));
}
