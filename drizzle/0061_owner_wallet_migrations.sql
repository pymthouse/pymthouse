-- Moving a payer's OpenMeter owner wallet into their builder account: their allocation as a user of the
-- platform default app (docs/adr-app-tenants.md, "Moving an owner"). One row per payer and plane.
--
-- The row is made when the payer is enrolled (at the default app's flip) or first migrated. While it
-- exists, the builder's starter credit is decided by the migration, not granted on first use. A payer
-- OpenMeter has no wallet for has nothing to move: their row is removed, and they get starter credit on
-- first use like any new builder.
-- quiesced_at is when the payer's last OpenMeter spend path closed: the wallet is read only after a quiet
-- period from then. The figures are frozen once read, so a retry credits from the row and never reads
-- OpenMeter again.

CREATE TABLE IF NOT EXISTS "owner_wallet_migrations" (
  "id" text PRIMARY KEY,
  -- The payer's external user id in the platform default app: a PymtHouse user id, or an agent's id.
  "payer_id" text NOT NULL,
  "livemode" boolean NOT NULL,
  -- enrolled: waiting to be moved; snapshotted: figures frozen, credit in progress; completed: credited
  -- and checked; needs_operator: a person decides (last_error says why).
  "status" text NOT NULL CHECK ("status" IN ('enrolled', 'snapshotted', 'completed', 'needs_operator')),
  "quiesced_at" timestamptz,
  -- Prepaid credit, moved 1:1.
  "paid_usd_micros" bigint CHECK ("paid_usd_micros" >= 0),
  -- The Starter plan's included usage left in the cycle when it was read.
  "trial_usd_micros" bigint CHECK ("trial_usd_micros" >= 0),
  -- The starter credit drawn for the payer: min(trial, starter amount), or the amount of a starter credit
  -- they already had.
  "starter_usd_micros" bigint CHECK ("starter_usd_micros" >= 0),
  "snapshotted_at" timestamptz,
  "completed_at" timestamptz,
  "last_error" text,
  "created_by" text REFERENCES "users"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  -- Snapshotted and completed rows carry their frozen figures.
  CHECK ("status" IN ('enrolled', 'needs_operator') OR ("snapshotted_at" IS NOT NULL AND "paid_usd_micros" IS NOT NULL
    AND "trial_usd_micros" IS NOT NULL AND "starter_usd_micros" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "owner_wallet_migrations_payer"
  ON "owner_wallet_migrations" ("payer_id", "livemode");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "owner_wallet_migrations_open"
  ON "owner_wallet_migrations" ("livemode", "payer_id") WHERE "status" IN ('enrolled', 'snapshotted');
