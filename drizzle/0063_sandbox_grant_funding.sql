-- An owner's live payment that funds their app's sandbox grant (docs/adr-app-tenants.md, "Money"): the
-- receipt's Stripe plane is live, and the tenant it funds is the app's sandbox one. Grant only, like
-- developer_grant_funding.
ALTER TABLE "clearinghouse_prepaid_receipts" DROP CONSTRAINT "ch_receipt_purpose";--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts" ADD CONSTRAINT "ch_receipt_purpose"
  CHECK ("purpose" IN ('end_user_prepaid', 'developer_grant_funding', 'sandbox_grant_funding'));--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts" DROP CONSTRAINT "ch_receipt_purpose_recipient";--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts" ADD CONSTRAINT "ch_receipt_purpose_recipient" CHECK (
  ("purpose" = 'end_user_prepaid' AND "actor_id" IS NOT NULL AND "allocation_id" IS NOT NULL)
  OR ("purpose" IN ('developer_grant_funding', 'sandbox_grant_funding') AND "actor_id" IS NULL AND "allocation_id" IS NULL)
);--> statement-breakpoint
ALTER TABLE "clearinghouse_prepaid_receipts" ADD CONSTRAINT "ch_receipt_sandbox_funding_live"
  CHECK ("purpose" <> 'sandbox_grant_funding' OR "livemode");
