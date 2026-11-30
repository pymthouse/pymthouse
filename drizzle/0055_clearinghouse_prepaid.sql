-- Routes are provisioned alongside an existing worker-owned M4 allocation.
CREATE TABLE "clearinghouse_payment_routes" (
  "app_id" text NOT NULL REFERENCES "developer_apps"("id"),
  "client_id" text NOT NULL,
  "end_user_id" text NOT NULL,
  "livemode" boolean NOT NULL,
  "grant_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "allocation_id" text NOT NULL,
  PRIMARY KEY ("client_id", "end_user_id", "livemode"),
  CONSTRAINT "ch_payment_grant_actor" UNIQUE ("grant_id", "actor_id"),
  UNIQUE ("allocation_id")
);
--> statement-breakpoint
CREATE TABLE "clearinghouse_prepaid_receipts" (
  "source_payment_id" text PRIMARY KEY,
  "app_id" text NOT NULL REFERENCES "developer_apps"("id"),
  "client_id" text NOT NULL,
  "end_user_id" text NOT NULL,
  "livemode" boolean NOT NULL,
  "grant_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "allocation_id" text NOT NULL,
  "amount_usd_micros" bigint NOT NULL CHECK ("amount_usd_micros" > 0),
  "currency" text NOT NULL CHECK ("currency" = 'USD'),
  "grant_credited_at" timestamptz,
  "credited_at" timestamptz,
  CHECK ("credited_at" IS NULL OR "grant_credited_at" IS NOT NULL)
);
