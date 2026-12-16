-- Merchant profiles (docs/adr-owner-vs-app-billing.md, Rule 5). One row per Stripe connected account, on one
-- plane, owned by a developer account. Apps point at it through app_stripe_connect_accounts, so several apps
-- of one owner can collect on the same account.
--
-- For one release app_billing_config and app_stripe_connect_accounts keep their own copy of the account, flags
-- and supplier: every write goes to the profile and is copied back to them, and readers still read them. A
-- rollback, or a deploy of older code, therefore needs nothing.
CREATE TABLE IF NOT EXISTS "merchant_profiles" (
  "id" text PRIMARY KEY NOT NULL,
  -- NULL means platform-owned.
  "owner_user_id" text REFERENCES "users"("id"),
  "livemode" boolean NOT NULL,
  "label" text NOT NULL,
  "stripe_connected_account_id" text NOT NULL,
  "stripe_onboarding_method" text,
  "stripe_charges_enabled" boolean NOT NULL DEFAULT false,
  "stripe_payouts_enabled" boolean NOT NULL DEFAULT false,
  "stripe_details_submitted" boolean NOT NULL DEFAULT false,
  -- Stripe's crypto_payments capability. NULL until something reads it.
  "stripe_crypto_payments_status" text,
  "connected_at" text,
  "supplier_country" text,
  "supplier_name" text,
  "supplier_business_type" text,
  "supplier_address_line1" text,
  "supplier_address_line2" text,
  "supplier_address_city" text,
  "supplier_address_state" text,
  "supplier_address_postal_code" text,
  "supplier_tax_id" text,
  "supplier_tax_id_on_file_at_stripe" boolean NOT NULL DEFAULT false,
  "supplier_synced_at" text,
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_merchant_profiles_account"
  ON "merchant_profiles" ("stripe_connected_account_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_merchant_profiles_owner" ON "merchant_profiles" ("owner_user_id");
--> statement-breakpoint
-- RESTRICT: a profile an app collects on cannot be deleted.
ALTER TABLE "app_stripe_connect_accounts" ADD COLUMN IF NOT EXISTS "merchant_profile_id" text
  REFERENCES "merchant_profiles"("id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_app_stripe_connect_accounts_profile"
  ON "app_stripe_connect_accounts" ("merchant_profile_id");
--> statement-breakpoint

-- Every account an app uses. An unfinished onboarding can exist only in app_billing_config. Supplier columns
-- there describe the active plane; the tax id the developer typed is shared by both planes.
CREATE TEMPORARY TABLE "merchant_profile_sources" ON COMMIT DROP AS
SELECT
  a."id" AS app_id, a."owner_id", a."name" AS app_name, a."created_at" AS app_created_at,
  TRUE AS active, c."stripe_livemode" AS livemode, btrim(c."stripe_connected_account_id") AS account_id,
  c."stripe_onboarding_method", c."stripe_charges_enabled", c."stripe_payouts_enabled",
  c."stripe_details_submitted", c."connected_at",
  c."supplier_country", c."supplier_name", c."supplier_business_type", c."supplier_address_line1",
  c."supplier_address_line2", c."supplier_address_city", c."supplier_address_state",
  c."supplier_address_postal_code", NULLIF(btrim(c."supplier_tax_id"), '') AS supplier_tax_id,
  c."supplier_tax_id_on_file_at_stripe", c."supplier_synced_at"
FROM "app_billing_config" c
JOIN "developer_apps" a ON a."id" = c."client_id"
WHERE btrim(c."stripe_connected_account_id") <> ''
UNION ALL
SELECT
  a."id", a."owner_id", a."name", a."created_at",
  FALSE, l."livemode", btrim(l."stripe_connected_account_id"),
  l."stripe_onboarding_method", l."stripe_charges_enabled", l."stripe_payouts_enabled",
  l."stripe_details_submitted", l."connected_at",
  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULLIF(btrim(c."supplier_tax_id"), ''), FALSE, NULL
FROM "app_stripe_connect_accounts" l
JOIN "developer_apps" a ON a."id" = l."client_id"
LEFT JOIN "app_billing_config" c ON c."client_id" = l."client_id"
WHERE btrim(l."stripe_connected_account_id") <> '';
--> statement-breakpoint

-- Nobody but a person can say whose account it is, so stop and name it. The migration runs in one
-- transaction: nothing is changed.
DO $$
DECLARE
  conflicts text;
  mismatched text;
BEGIN
  SELECT string_agg(account_id, ', ' ORDER BY account_id) INTO conflicts FROM (
    SELECT account_id FROM "merchant_profile_sources" GROUP BY account_id HAVING count(DISTINCT owner_id) > 1
  ) s;
  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'merchant_profiles: apps of different owners share a Stripe account: %', conflicts;
  END IF;

  SELECT string_agg(account_id, ', ' ORDER BY account_id) INTO conflicts FROM (
    SELECT account_id FROM "merchant_profile_sources" GROUP BY account_id HAVING count(DISTINCT livemode) > 1
  ) s;
  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'merchant_profiles: a Stripe account is stored as both live and sandbox: %', conflicts;
  END IF;

  SELECT string_agg(account_id, ', ' ORDER BY account_id) INTO conflicts FROM (
    SELECT account_id FROM "merchant_profile_sources" GROUP BY account_id HAVING count(DISTINCT supplier_tax_id) > 1
  ) s;
  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'merchant_profiles: apps sharing a Stripe account have different tax ids: %', conflicts;
  END IF;

  SELECT string_agg(active.app_id, ', ' ORDER BY active.app_id) INTO mismatched
  FROM "merchant_profile_sources" active
  JOIN "merchant_profile_sources" parked
    ON parked.app_id = active.app_id AND parked.livemode = active.livemode AND NOT parked.active
  WHERE active.active AND parked.account_id <> active.account_id;
  IF mismatched IS NOT NULL THEN
    RAISE WARNING 'merchant_profiles: kept the active account where the parked copy named another: %', mismatched;
  END IF;
END $$;
--> statement-breakpoint

INSERT INTO "merchant_profiles" (
  "id", "owner_user_id", "livemode", "label", "stripe_connected_account_id", "stripe_onboarding_method",
  "stripe_charges_enabled", "stripe_payouts_enabled", "stripe_details_submitted", "connected_at",
  "supplier_country", "supplier_name", "supplier_business_type", "supplier_address_line1",
  "supplier_address_line2", "supplier_address_city", "supplier_address_state", "supplier_address_postal_code",
  "supplier_tax_id", "supplier_tax_id_on_file_at_stripe", "supplier_synced_at", "created_at", "updated_at"
)
SELECT DISTINCT ON (s.account_id)
  gen_random_uuid()::text, s.owner_id, s.livemode, s.app_name, s.account_id, s."stripe_onboarding_method",
  s."stripe_charges_enabled", s."stripe_payouts_enabled", s."stripe_details_submitted", s."connected_at",
  s."supplier_country", s."supplier_name", s."supplier_business_type", s."supplier_address_line1",
  s."supplier_address_line2", s."supplier_address_city", s."supplier_address_state",
  s."supplier_address_postal_code",
  max(s.supplier_tax_id) OVER (PARTITION BY s.account_id),
  s."supplier_tax_id_on_file_at_stripe", s."supplier_synced_at",
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM "merchant_profile_sources" s
ORDER BY s.account_id, s.active DESC, s."supplier_synced_at" DESC NULLS LAST, s.app_created_at, s.app_id
ON CONFLICT ("stripe_connected_account_id") DO NOTHING;
--> statement-breakpoint

-- A link row for each app's active plane, naming the account the app uses now.
INSERT INTO "app_stripe_connect_accounts" (
  "id", "client_id", "livemode", "stripe_connected_account_id", "stripe_onboarding_method",
  "stripe_charges_enabled", "stripe_payouts_enabled", "stripe_details_submitted", "connected_at",
  "created_at", "updated_at"
)
SELECT
  gen_random_uuid()::text, s.app_id, s.livemode, s.account_id, s."stripe_onboarding_method",
  s."stripe_charges_enabled", s."stripe_payouts_enabled", s."stripe_details_submitted", s."connected_at",
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM "merchant_profile_sources" s
WHERE s.active
ON CONFLICT ("client_id", "livemode") DO UPDATE SET
  "stripe_connected_account_id" = EXCLUDED."stripe_connected_account_id",
  "stripe_onboarding_method" = EXCLUDED."stripe_onboarding_method",
  "stripe_charges_enabled" = EXCLUDED."stripe_charges_enabled",
  "stripe_payouts_enabled" = EXCLUDED."stripe_payouts_enabled",
  "stripe_details_submitted" = EXCLUDED."stripe_details_submitted",
  "connected_at" = EXCLUDED."connected_at",
  "updated_at" = EXCLUDED."updated_at";
--> statement-breakpoint
UPDATE "app_stripe_connect_accounts" l
SET "merchant_profile_id" = p."id"
FROM "merchant_profiles" p
WHERE p."stripe_connected_account_id" = btrim(l."stripe_connected_account_id");
