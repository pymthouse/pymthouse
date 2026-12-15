-- Saved IANA timezone override for usage views (plan: usage-timezone-setting).
-- NULL means "use the browser's timezone" (the pmth_browser_tz cookie); a value
-- is a canonical IANA name written by PATCH /api/v1/me/account.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "timezone" text;