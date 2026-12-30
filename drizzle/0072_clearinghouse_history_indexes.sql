-- Payment history reads for the management UI (docs/design-management-ui.md, section 5.2). Until now
-- receipts were read only by their primary key and by what is due, and the promo ledger by what is
-- pending. Nothing here changes a row.
--
-- A tenant's receipts, newest first.
CREATE INDEX IF NOT EXISTS "ch_receipts_tenant_created"
  ON "clearinghouse_prepaid_receipts" ("tenant_id", "created_at");
--> statement-breakpoint
-- One payer's receipts in one app. payer_id is the app's own external user id, so it is unique only
-- together with client_id (docs/adr-app-tenants.md).
CREATE INDEX IF NOT EXISTS "ch_receipts_payer_created"
  ON "clearinghouse_prepaid_receipts" ("client_id", "payer_id", "created_at");
--> statement-breakpoint
-- A builder's credits, newest first.
CREATE INDEX IF NOT EXISTS "platform_promo_ledger_payer_created"
  ON "platform_promo_ledger" ("payer_id", "created_at");
