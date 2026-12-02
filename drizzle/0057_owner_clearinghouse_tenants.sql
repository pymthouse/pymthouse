-- One M4 tenant (= grant) per app owner per Stripe plane (docs/adr-owner-tenants.md).
--
-- Replaces developer_apps.m4_tenant_id_live / m4_tenant_id_sandbox, one tenant per
-- app per plane. Those columns are backfilled here and kept, unread, for one
-- release. An owner whose apps name two different tenants on one plane cannot be
-- backfilled: the migration stops, and an operator rebinds those apps first.
CREATE TABLE IF NOT EXISTS "owner_clearinghouse_tenants" (
  "owner_id" text NOT NULL REFERENCES "users"("id"),
  "livemode" boolean NOT NULL,
  "tenant_id" text NOT NULL,
  "router_registered_at" timestamptz,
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
