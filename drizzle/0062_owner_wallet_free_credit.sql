-- Free credit in an owner wallet moves from promo, not 1:1 (docs/adr-app-tenants.md, "Moving an owner").
-- Konnect keeps one balance per wallet. Its grants say where credit came from (`pymthouse topup` and
-- `pymthouse onramp` were paid for; trial, manual, promo and plan_adjustment were not), so the snapshot splits
-- the balance: paid credit up to what was paid for, the rest free.

-- The free part of the balance, drawn from the platform's promo when the wallet moves.
ALTER TABLE "owner_wallet_migrations" ADD COLUMN "free_usd_micros" bigint CHECK ("free_usd_micros" >= 0);--> statement-breakpoint
ALTER TABLE "owner_wallet_migrations" ADD CONSTRAINT "owner_wallet_migrations_free_frozen"
  CHECK ("status" IN ('enrolled', 'needs_operator') OR "free_usd_micros" IS NOT NULL);--> statement-breakpoint

-- A promo draw for a moved wallet's free credit: one per migration row.
ALTER TABLE "platform_promo_ledger" DROP CONSTRAINT "platform_promo_ledger_kind_check";--> statement-breakpoint
ALTER TABLE "platform_promo_ledger" ADD CONSTRAINT "platform_promo_ledger_kind_check"
  CHECK ("kind" IN ('fund', 'starter', 'credit', 'migration'));
