-- Builders' promotional credit from the platform grant (docs/adr-app-tenants.md, "Platform promo").
--
-- The platform default app's grant holds builders' own accounts. The admin also funds it from the
-- platform's own money, with no payment, and moves that money into builders' allocations as starter
-- credit or as a customer-service credit. This ledger records each of those operations, so that promo
-- draws never exceed what the admin funded: a payer's own top-up passes through the same grant's
-- unallotted balance on its way to their allocation, and must never pay for someone's promo.

CREATE TABLE IF NOT EXISTS "platform_promo_ledger" (
  "id" text PRIMARY KEY,
  "livemode" boolean NOT NULL,
  -- fund: money into the platform grant; starter, credit: grant to a builder's allocation.
  "kind" text NOT NULL CHECK ("kind" IN ('fund', 'starter', 'credit')),
  -- The default-app user credited (their external user id); NULL for fund.
  "payer_id" text,
  "amount_usd_micros" bigint NOT NULL CHECK ("amount_usd_micros" > 0),
  "operation_ref" text NOT NULL UNIQUE,
  -- pending: reserved, M4 not yet confirmed; applied: done; failed: refused by M4, reservation released.
  "status" text NOT NULL CHECK ("status" IN ('pending', 'applied', 'failed')),
  "note" text,
  "created_by" text REFERENCES "users"("id"),
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK (("kind" = 'fund') = ("payer_id" IS NULL))
);
--> statement-breakpoint
-- A builder's starter credit is granted once per plane.
CREATE UNIQUE INDEX IF NOT EXISTS "platform_promo_starter_once"
  ON "platform_promo_ledger" ("payer_id", "livemode") WHERE "kind" = 'starter';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_promo_ledger_pending"
  ON "platform_promo_ledger" ("created_at") WHERE "status" = 'pending';
