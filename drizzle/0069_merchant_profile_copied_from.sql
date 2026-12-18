-- Which merchant profile the account, flags, seller and tax id on this row were last copied from. Older code
-- does not know the column, so it shows whether a value it left there was typed for this merchant or belongs to
-- the one the app had before. Drop it together with those columns.
ALTER TABLE "app_billing_config" ADD COLUMN IF NOT EXISTS "copied_from_profile_id" text
  REFERENCES "merchant_profiles"("id") ON DELETE SET NULL;
--> statement-breakpoint
UPDATE "app_billing_config" c SET "copied_from_profile_id" = p."id"
FROM "app_stripe_connect_accounts" l
JOIN "merchant_profiles" p ON p."id" = l."merchant_profile_id"
WHERE l."client_id" = c."client_id" AND l."livemode" = c."stripe_livemode"
  AND btrim(c."stripe_connected_account_id") = p."stripe_connected_account_id";
