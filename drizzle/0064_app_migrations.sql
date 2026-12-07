-- Moving an app from OpenMeter to the clearinghouse (docs/adr-app-tenants.md, "Moving an app"). One row per
-- app, made when its balance authority is flipped to m4.
--
-- flipped_at is when the flip took effect: from then the old signer refuses the app at every balance, so its
-- users' OpenMeter balances stop changing, and they are read only after a quiet period from then. A merchant
-- app's users' OpenMeter plans end: paid plans at the end of their period, plans not yet started at once.
-- subscriptions_cancelled_at is when every one had. The app's users' balances move in their own rows.

CREATE TABLE IF NOT EXISTS "app_migrations" (
  "app_id" text PRIMARY KEY REFERENCES "developer_apps"("id") ON DELETE CASCADE,
  -- flipped: authority is m4, follow-up steps may remain (last_error says what failed last); completed:
  -- nothing left to do for the app itself.
  "status" text NOT NULL CHECK ("status" IN ('flipped', 'completed')),
  "flipped_at" timestamptz NOT NULL,
  -- The app's Stripe plane at the flip; null for an app with no billing configuration.
  "livemode" boolean,
  "subscriptions_cancelled_at" timestamptz,
  "last_error" text,
  "created_by" text REFERENCES "users"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_migrations_open" ON "app_migrations" ("app_id") WHERE "status" = 'flipped';
