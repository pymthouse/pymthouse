-- The connected account and Stripe mode each Connect payment was created on, keyed by Stripe's own id for it
-- (cs_… or pi_…). Settlement reads it so a payment that arrives after its app was relinked in the same mode still
-- settles on the account that took it. Payments created before this table have no row and settle through the
-- app's links, as before.
CREATE TABLE IF NOT EXISTS "stripe_connect_payments" (
  "stripe_payment_id" text PRIMARY KEY NOT NULL,
  "app_id" text NOT NULL REFERENCES "developer_apps"("id") ON DELETE CASCADE,
  "stripe_connected_account_id" text NOT NULL,
  "livemode" boolean NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_stripe_connect_payments_app" ON "stripe_connect_payments" ("app_id");
