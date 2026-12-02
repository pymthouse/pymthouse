-- One M4 tenant (= grant) per app owner per Stripe plane (docs/adr-owner-tenants.md).
--
-- Replaces developer_apps.m4_tenant_id_live / m4_tenant_id_sandbox, one tenant per
-- app per plane. Those columns are backfilled here and kept, unread, for one
-- release. An owner whose apps name two different tenants on one plane cannot be
-- backfilled, nor can a tenant named by two owners or on both planes of one owner:
-- the migration stops, and an operator rebinds those apps first.
CREATE TABLE IF NOT EXISTS "owner_clearinghouse_tenants" (
  "owner_id" text NOT NULL REFERENCES "users"("id"),
  "livemode" boolean NOT NULL,
  "tenant_id" text NOT NULL,
  "router_registered_at" timestamptz,
  "owner_allocation_id" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("owner_id", "livemode")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "owner_ch_tenant_id" ON "owner_clearinghouse_tenants" ("tenant_id");--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "developer_apps" WHERE trim("m4_tenant_id_live") <> ''
    GROUP BY "owner_id" HAVING count(DISTINCT trim("m4_tenant_id_live")) > 1
  ) OR EXISTS (
    SELECT 1 FROM "developer_apps" WHERE trim("m4_tenant_id_sandbox") <> ''
    GROUP BY "owner_id" HAVING count(DISTINCT trim("m4_tenant_id_sandbox")) > 1
  ) THEN
    RAISE EXCEPTION 'an owner''s apps are bound to different M4 tenants on one plane: rebind them to one before migrating';
  END IF;
  -- A tenant funds one owner's one plane: two owners, or both planes of one owner, cannot share it.
  IF EXISTS (
    SELECT 1 FROM (
      SELECT "owner_id", true AS "livemode", trim("m4_tenant_id_live") AS "tenant_id" FROM "developer_apps"
      WHERE trim("m4_tenant_id_live") <> ''
      UNION
      SELECT "owner_id", false, trim("m4_tenant_id_sandbox") FROM "developer_apps"
      WHERE trim("m4_tenant_id_sandbox") <> ''
    ) "bound"
    GROUP BY "tenant_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'an M4 tenant is bound for more than one owner or plane: rebind those apps before migrating';
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "owner_clearinghouse_tenants" ("owner_id", "livemode", "tenant_id")
  SELECT DISTINCT "owner_id", true, trim("m4_tenant_id_live") FROM "developer_apps"
  WHERE trim("m4_tenant_id_live") <> ''
  ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "owner_clearinghouse_tenants" ("owner_id", "livemode", "tenant_id")
  SELECT DISTINCT "owner_id", false, trim("m4_tenant_id_sandbox") FROM "developer_apps"
  WHERE trim("m4_tenant_id_sandbox") <> ''
  ON CONFLICT DO NOTHING;--> statement-breakpoint
-- An app on M4 no longer needs a tenant of its own: its owner's is made when first needed.
ALTER TABLE "developer_apps" DROP CONSTRAINT IF EXISTS "developer_apps_m4_authority_tenant_check";
