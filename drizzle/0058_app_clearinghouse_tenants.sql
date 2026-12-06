-- One M4 tenant (= grant) per app per Stripe plane (docs/adr-app-tenants.md). The app's owner operates it,
-- and the allocations of the app's users live under it. An owner's own usage is paid from their builder
-- allocation in the platform default app's tenant, so no owner allocation is carried over: the owner
-- allocations (actor owner-{users.id}) could never be funded, and are left behind at $0.
--
-- Replaces owner_clearinghouse_tenants (0057), one tenant per owner per plane, which is backfilled here and
-- kept, unread, for one release. Each owner tenant moves to the one app whose payment routes or receipts
-- name it, or, with none, to the owner's only M4 app. A tenant two apps used, or one no app used whose owner
-- has several M4 apps or none, cannot be placed: the migration stops, and an operator decides first.
CREATE TABLE IF NOT EXISTS "app_clearinghouse_tenants" (
  "app_id" text NOT NULL REFERENCES "developer_apps"("id"),
  "livemode" boolean NOT NULL,
  "tenant_id" text NOT NULL,
  "router_registered_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("app_id", "livemode")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_ch_tenant_id" ON "app_clearinghouse_tenants" ("tenant_id");--> statement-breakpoint
CREATE TEMP TABLE "owner_tenant_placement" AS
  SELECT
    t."owner_id",
    t."livemode",
    t."tenant_id",
    t."router_registered_at",
    t."created_at",
    (
      SELECT array_agg(DISTINCT used."app_id")
      FROM (
        SELECT r."app_id" FROM "clearinghouse_payment_routes" r WHERE r."tenant_id" = t."tenant_id"
        UNION
        SELECT p."app_id" FROM "clearinghouse_prepaid_receipts" p
        WHERE p."tenant_id" = t."tenant_id" AND p."app_id" IS NOT NULL
      ) used
      JOIN "developer_apps" d ON d."id" = used."app_id" AND d."owner_id" = t."owner_id"
    ) AS "used_apps",
    (
      SELECT array_agg(d."id") FROM "developer_apps" d
      WHERE d."owner_id" = t."owner_id" AND d."balance_authority" = 'm4'
    ) AS "m4_apps"
  FROM "owner_clearinghouse_tenants" t;--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "owner_tenant_placement" WHERE cardinality("used_apps") > 1) THEN
    RAISE EXCEPTION 'an owner''s M4 tenant holds payments of more than one app: decide which app keeps it before migrating';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "owner_tenant_placement" WHERE "used_apps" IS NULL AND cardinality("m4_apps") > 1
  ) THEN
    RAISE EXCEPTION 'an owner''s unused M4 tenant cannot be placed: the owner has several M4 apps';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "owner_tenant_placement" WHERE "used_apps" IS NULL AND "m4_apps" IS NULL
  ) THEN
    RAISE EXCEPTION 'an owner''s unused M4 tenant cannot be placed: the owner has no M4 app';
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "app_clearinghouse_tenants"
  ("app_id", "livemode", "tenant_id", "router_registered_at", "created_at")
  SELECT
    coalesce("used_apps"[1], "m4_apps"[1]),
    "livemode",
    "tenant_id",
    "router_registered_at",
    "created_at"
  FROM "owner_tenant_placement"
  ON CONFLICT DO NOTHING;--> statement-breakpoint
DROP TABLE "owner_tenant_placement";
