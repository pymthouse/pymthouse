-- Prepaid USD funding through the M4 clearinghouse.
--
-- Replaces the draft tables from the unmerged prototype (#621). They held only
-- prototype rows, so a preview database that applied the draft is reset here.
DROP TABLE IF EXISTS "clearinghouse_prepaid_receipts";--> statement-breakpoint
DROP TABLE IF EXISTS "clearinghouse_payment_routes";--> statement-breakpoint

-- Which ledger holds an app's prepaid balance, and the M4 tenant (= grant) it
-- funds per Stripe plane: a sandbox payment never funds the live grant. All
-- admin-set (scripts/clearinghouse-bind-app-tenant.ts).
ALTER TABLE "developer_apps" ADD COLUMN IF NOT EXISTS "m4_tenant_id_live" text;--> statement-breakpoint
ALTER TABLE "developer_apps" ADD COLUMN IF NOT EXISTS "m4_tenant_id_sandbox" text;--> statement-breakpoint
ALTER TABLE "developer_apps"
  ADD COLUMN IF NOT EXISTS "balance_authority" text NOT NULL DEFAULT 'openmeter';--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "developer_apps"
    ADD CONSTRAINT "developer_apps_balance_authority_check"
    CHECK ("balance_authority" IN ('openmeter', 'm4'));
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "developer_apps"
    ADD CONSTRAINT "developer_apps_m4_authority_tenant_check"
    CHECK ("balance_authority" <> 'm4'
      OR "m4_tenant_id_live" IS NOT NULL OR "m4_tenant_id_sandbox" IS NOT NULL);
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint

-- One route per payer and Stripe plane. End users name a pre-provisioned
-- allocation; owner wallets fund the grant only.
CREATE TABLE "clearinghouse_payment_routes" (
  "app_id" text NOT NULL REFERENCES "developer_apps"("id"),
  "payer_id" text NOT NULL,
  "livemode" boolean NOT NULL,
  "tenant_id" text NOT NULL,
  "actor_id" text,
  "allocation_id" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("app_id", "payer_id", "livemode"),
  CONSTRAINT "ch_route_actor_allocation_pair"
    CHECK (("actor_id" IS NULL) = ("allocation_id" IS NULL)),
  CONSTRAINT "ch_route_owner_grant_only"
    CHECK (("payer_id" LIKE 'owner:%') = ("actor_id" IS NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX "ch_route_plane_allocation"
  ON "clearinghouse_payment_routes" ("livemode", "allocation_id")
  WHERE "allocation_id" IS NOT NULL;--> statement-breakpoint

-- One durable receipt per captured PaymentIntent. The saga replays from here
-- with the same operation refs until the receipt completes.
CREATE TABLE "clearinghouse_prepaid_receipts" (
  "livemode" boolean NOT NULL,
  "stripe_account_id" text NOT NULL,
  "payment_intent_id" text NOT NULL,
  "app_id" text NOT NULL REFERENCES "developer_apps"("id"),
  "client_id" text NOT NULL,
  "payer_id" text NOT NULL,
  "purpose" text NOT NULL,
  "tenant_id" text NOT NULL,
  "actor_id" text,
  "allocation_id" text,
  "amount_usd_micros" bigint NOT NULL,
  "currency" text NOT NULL DEFAULT 'USD',
  "state" text NOT NULL DEFAULT 'received',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "next_attempt_at" timestamptz,
  "lease_expires_at" timestamptz,
  "grant_applied_at" timestamptz,
  "completed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("livemode", "stripe_account_id", "payment_intent_id"),
  CONSTRAINT "ch_receipt_amount_positive" CHECK ("amount_usd_micros" > 0),
  CONSTRAINT "ch_receipt_currency_usd" CHECK ("currency" = 'USD'),
  CONSTRAINT "ch_receipt_purpose"
    CHECK ("purpose" IN ('end_user_prepaid', 'developer_grant_funding')),
  CONSTRAINT "ch_receipt_state" CHECK ("state" IN
    ('received', 'grant_applied', 'completed', 'retry_due', 'needs_operator', 'held')),
  CONSTRAINT "ch_receipt_purpose_recipient" CHECK (
    ("purpose" = 'end_user_prepaid' AND "actor_id" IS NOT NULL AND "allocation_id" IS NOT NULL)
    OR ("purpose" = 'developer_grant_funding' AND "actor_id" IS NULL AND "allocation_id" IS NULL)
  ),
  CONSTRAINT "ch_receipt_completed_at" CHECK (("state" = 'completed') = ("completed_at" IS NOT NULL))
);--> statement-breakpoint
CREATE INDEX "ch_receipts_due" ON "clearinghouse_prepaid_receipts" ("state", "next_attempt_at");
