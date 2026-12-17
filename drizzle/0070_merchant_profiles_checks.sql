-- What 0067 should have done itself; staging had already applied it. The first two statements only look at profiles 0067
-- created in this same transaction (Drizzle runs all pending migrations in one), which carry its now(). On a
-- database that already had profiles they do nothing.
--
-- 0067 took an account's flags from the app that last read the seller, which can be older than a restriction
-- another app was told of, and 0068 then copied them to every app. Which copy was right is lost by now, so stop.
-- Nothing is changed: 0067 to 0069 are rolled back too.
DO $$
DECLARE
  shared text;
BEGIN
  SELECT string_agg(account, ', ' ORDER BY account) INTO shared FROM (
    SELECT p."stripe_connected_account_id" AS account
    FROM "merchant_profiles" p
    JOIN "app_stripe_connect_accounts" l ON l."merchant_profile_id" = p."id"
    WHERE p."created_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    GROUP BY p."id" HAVING count(*) > 1
  ) s;
  IF shared IS NOT NULL THEN
    RAISE EXCEPTION 'merchant_profiles: apps share a Stripe account, disconnect it from all but one first: %', shared;
  END IF;
END $$;
--> statement-breakpoint
-- A disconnect used to leave the tax id on the app, and 0067 gave it to the app's account on the other plane.
UPDATE "merchant_profiles" p SET "supplier_tax_id" = NULL
WHERE p."created_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND NOT EXISTS (
    SELECT 1 FROM "app_stripe_connect_accounts" l
    JOIN "app_billing_config" c ON c."client_id" = l."client_id"
    WHERE l."merchant_profile_id" = p."id" AND btrim(c."stripe_connected_account_id") <> ''
  );
--> statement-breakpoint
-- 0067 trimmed account ids on the profiles, but not on the links of parked accounts.
UPDATE "app_stripe_connect_accounts" SET "stripe_connected_account_id" = btrim("stripe_connected_account_id")
WHERE "stripe_connected_account_id" <> btrim("stripe_connected_account_id");
--> statement-breakpoint
-- 0069 added this to tell whose tax id and seller older code left on the row. Those are no longer taken in.
ALTER TABLE "app_billing_config" DROP COLUMN IF EXISTS "copied_from_profile_id";
