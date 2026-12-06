-- The starter credit each builder gets once in their M4 account, moved from the platform grant's promo
-- (docs/adr-app-tenants.md, "Platform promo"). A builder's owner billing override
-- (owner_billing_config.starter_included_usd_micros) sets their own amount. NULL here means the built-in
-- default ($5); "0" turns starter credit off.
ALTER TABLE "platform_billing_settings" ADD COLUMN IF NOT EXISTS "builder_starter_credit_usd_micros" text;
