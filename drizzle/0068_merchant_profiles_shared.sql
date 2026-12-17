-- Follow-up to 0067, which staging had already applied.
--
-- Deleting a user deletes their merchant profiles, so account deletion in code from before profiles still
-- works. A profile an app uses still cannot go: the app's link restricts it.
ALTER TABLE "merchant_profiles" DROP CONSTRAINT IF EXISTS "merchant_profiles_owner_user_id_fkey";
--> statement-breakpoint
ALTER TABLE "merchant_profiles" ADD CONSTRAINT "merchant_profiles_owner_user_id_fkey"
  FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- Apps that shared an account each had their own copy of its flags and supplier. Make them agree with the
-- profile: from here on, a copy that differs means older code wrote it.
UPDATE "app_stripe_connect_accounts" l SET
  "stripe_onboarding_method" = p."stripe_onboarding_method",
  "stripe_charges_enabled" = p."stripe_charges_enabled",
  "stripe_payouts_enabled" = p."stripe_payouts_enabled",
  "stripe_details_submitted" = p."stripe_details_submitted",
  "connected_at" = p."connected_at"
FROM "merchant_profiles" p
WHERE p."id" = l."merchant_profile_id"
  AND (SELECT count(*) FROM "app_stripe_connect_accounts" s WHERE s."merchant_profile_id" = p."id") > 1;
--> statement-breakpoint
UPDATE "app_billing_config" c SET
  "stripe_onboarding_method" = p."stripe_onboarding_method",
  "stripe_charges_enabled" = p."stripe_charges_enabled",
  "stripe_payouts_enabled" = p."stripe_payouts_enabled",
  "stripe_details_submitted" = p."stripe_details_submitted",
  "connected_at" = p."connected_at",
  "supplier_country" = p."supplier_country",
  "supplier_name" = p."supplier_name",
  "supplier_business_type" = p."supplier_business_type",
  "supplier_address_line1" = p."supplier_address_line1",
  "supplier_address_line2" = p."supplier_address_line2",
  "supplier_address_city" = p."supplier_address_city",
  "supplier_address_state" = p."supplier_address_state",
  "supplier_address_postal_code" = p."supplier_address_postal_code",
  "supplier_tax_id" = p."supplier_tax_id",
  "supplier_tax_id_on_file_at_stripe" = p."supplier_tax_id_on_file_at_stripe",
  "supplier_synced_at" = p."supplier_synced_at"
FROM "app_stripe_connect_accounts" l
JOIN "merchant_profiles" p ON p."id" = l."merchant_profile_id"
WHERE l."client_id" = c."client_id" AND l."livemode" = c."stripe_livemode"
  AND btrim(c."stripe_connected_account_id") = p."stripe_connected_account_id"
  AND (SELECT count(*) FROM "app_stripe_connect_accounts" s WHERE s."merchant_profile_id" = p."id") > 1;
