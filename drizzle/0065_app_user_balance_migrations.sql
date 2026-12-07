-- Moving an app user's OpenMeter balance into their allocation in the app's tenant, after the app moved
-- (docs/adr-app-tenants.md, "Moving an app"). One row per user of a moved app, made when the app is flipped.
--
-- The app's flip closed every OpenMeter spend path of its users (app_migrations.flipped_at): the balance is
-- read only after a quiet period from then. Paid credit moves 1:1; free credit is dropped and only recorded.
-- The figures are frozen once read, so a retry credits from the row and never reads OpenMeter again.

CREATE TABLE IF NOT EXISTS "app_user_balance_migrations" (
  "id" text PRIMARY KEY,
  "app_id" text NOT NULL REFERENCES "app_migrations"("app_id") ON DELETE CASCADE,
  "external_user_id" text NOT NULL,
  -- enrolled: waiting to be moved; snapshotted: figures frozen, credit in progress; completed: credited
  -- and checked; needs_operator: a person decides (last_error says why).
  "status" text NOT NULL CHECK ("status" IN ('enrolled', 'snapshotted', 'completed', 'needs_operator')),
  -- Prepaid credit, moved 1:1.
  "paid_usd_micros" bigint CHECK ("paid_usd_micros" >= 0),
  -- Credit granted free, which is not moved (owner decision, 2026-12-06).
  "free_usd_micros" bigint CHECK ("free_usd_micros" >= 0),
  "snapshotted_at" timestamptz,
  "completed_at" timestamptz,
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  -- Snapshotted and completed rows carry their frozen figures.
  CHECK ("status" IN ('enrolled', 'needs_operator') OR ("snapshotted_at" IS NOT NULL AND "paid_usd_micros" IS NOT NULL
    AND "free_usd_micros" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_user_balance_migrations_user"
  ON "app_user_balance_migrations" ("app_id", "external_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_user_balance_migrations_open"
  ON "app_user_balance_migrations" ("id") WHERE "status" IN ('enrolled', 'snapshotted');
