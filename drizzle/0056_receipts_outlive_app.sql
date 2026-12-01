-- A prepaid receipt outlives its developer app.
--
-- A payment can reach the Stripe webhook after its app was deleted: a Checkout
-- session completed late, an off-session auto-top-up, or a redelivery days
-- later. Such a payment is recorded as a `held` receipt with no app, so an
-- operator can refund or fund it, instead of being dropped. Deleting an app
-- keeps its receipts, with app_id cleared, as payment history.
ALTER TABLE "clearinghouse_prepaid_receipts"
  DROP CONSTRAINT IF EXISTS "clearinghouse_prepaid_receipts_app_id_fkey";--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts" ALTER COLUMN "app_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts"
  ADD CONSTRAINT "clearinghouse_prepaid_receipts_app_id_fkey"
  FOREIGN KEY ("app_id") REFERENCES "developer_apps"("id") ON DELETE SET NULL;
