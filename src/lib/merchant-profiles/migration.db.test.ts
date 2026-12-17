/**
 * Runs the merchant profile migrations on a private copy of the tables they
 * read, in the states production data can be in. Delete it with the old
 * columns.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import postgres from "postgres";

import { test } from "@/test-utils/db-guard";

const FILES = [
  "0067_merchant_profiles.sql",
  "0068_merchant_profiles_shared.sql",
  "0069_merchant_profile_copied_from.sql",
  "0070_merchant_profiles_checks.sql",
];

type Sql = postgres.ReservedSql;

/** One connection whose tables are empty copies, as they were before 0067. */
async function beforeMigration(t: TestContext): Promise<Sql> {
  const client = postgres(process.env.DATABASE_URL as string, {
    max: 1,
    onnotice: () => {},
  });
  const schema = `migration_${randomUUID().replaceAll("-", "")}`;
  const sql = await client.reserve();
  t.after(async () => {
    await sql`ROLLBACK`.simple().catch(() => undefined);
    await sql.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
    sql.release();
    await client.end({ timeout: 5 });
  });
  await sql.unsafe(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
  for (const table of [
    "users",
    "developer_apps",
    "app_billing_config",
    "app_stripe_connect_accounts",
  ]) {
    await sql.unsafe(
      `CREATE TABLE "${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING INDEXES)`,
    );
  }
  await sql`ALTER TABLE app_stripe_connect_accounts DROP COLUMN merchant_profile_id`;
  return sql;
}

/** Like Drizzle: everything pending in one transaction. */
async function migrate(sql: Sql, files = FILES): Promise<void> {
  await sql`BEGIN`;
  for (const file of files) {
    const text = readFileSync(path.join(process.cwd(), "drizzle", file), "utf8");
    for (const statement of text.split("--> statement-breakpoint")) {
      await sql.unsafe(statement);
    }
  }
  await sql`COMMIT`;
}

async function addApp(
  sql: Sql,
  app: string,
  owner: string,
  config?: { account: string | null; livemode: boolean; taxId?: string; supplier?: string; syncedAt?: string },
): Promise<void> {
  await sql`INSERT INTO users ${sql({
    id: owner,
    email: `${owner}@test.invalid`,
    oauth_provider: "test",
    oauth_subject: owner,
    role: "developer",
    created_at: "2026-01-01",
  })} ON CONFLICT (id) DO NOTHING`;
  await sql`INSERT INTO developer_apps ${sql({
    id: app,
    owner_id: owner,
    name: `Name of ${app}`,
    created_at: `2026-01-01 ${app}`,
    updated_at: "2026-01-01",
  })}`;
  if (config) {
    await sql`INSERT INTO app_billing_config ${sql({
      id: app,
      client_id: app,
      stripe_livemode: config.livemode,
      stripe_connected_account_id: config.account,
      stripe_charges_enabled: true,
      stripe_details_submitted: true,
      supplier_name: config.supplier ?? null,
      supplier_tax_id: config.taxId ?? null,
      supplier_synced_at: config.syncedAt ?? null,
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    })}`;
  }
}

async function park(sql: Sql, app: string, account: string, livemode: boolean) {
  await sql`INSERT INTO app_stripe_connect_accounts ${sql({
    id: `${app}-${livemode}`,
    client_id: app,
    livemode,
    stripe_connected_account_id: account,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  })}`;
}

async function links(sql: Sql) {
  return [
    ...(await sql`
      SELECT l.client_id AS app, l.livemode, p.stripe_connected_account_id AS account
      FROM app_stripe_connect_accounts l
      JOIN merchant_profiles p ON p.id = l.merchant_profile_id AND p.livemode = l.livemode
        AND p.stripe_connected_account_id = l.stripe_connected_account_id
      ORDER BY l.client_id, l.livemode`),
  ].map((row) => ({ ...row }));
}

test("0067 gives every account one profile and every app a link for each plane it uses", async (t) => {
  const sql = await beforeMigration(t);
  // An onboarding that never finished is only on the billing row.
  await addApp(sql, "active_only", "ann", { account: " acct_active ", livemode: false });
  await addApp(sql, "parked_only", "ann", { account: null, livemode: true });
  await park(sql, "parked_only", " acct_parked ", false);
  await addApp(sql, "both", "bob", {
    account: "acct_both_live",
    livemode: true,
    supplier: "Bob GmbH",
    taxId: "DE1",
  });
  await park(sql, "both", "acct_both_live", true);
  await park(sql, "both", "acct_both_sandbox", false);
  // A disconnect left the sandbox merchant's tax id on the app.
  await addApp(sql, "left_tax", "cat", { account: null, livemode: false, taxId: "DE2" });
  await park(sql, "left_tax", "acct_left_tax", true);
  // The parked copy disagrees with the account the app uses.
  await addApp(sql, "mismatch", "dan", { account: "acct_used", livemode: true });
  await park(sql, "mismatch", "acct_stale", true);
  await addApp(sql, "blank", "dan", { account: "  ", livemode: true });
  await addApp(sql, "no_billing", "dan");

  await migrate(sql);

  assert.deepEqual(await links(sql), [
    { app: "active_only", livemode: false, account: "acct_active" },
    { app: "both", livemode: false, account: "acct_both_sandbox" },
    { app: "both", livemode: true, account: "acct_both_live" },
    { app: "left_tax", livemode: true, account: "acct_left_tax" },
    { app: "mismatch", livemode: true, account: "acct_used" },
    { app: "parked_only", livemode: false, account: "acct_parked" },
  ]);

  const profiles = await sql`
    SELECT stripe_connected_account_id AS account, owner_user_id AS owner, label,
      stripe_charges_enabled AS charges, supplier_name AS supplier, supplier_tax_id AS tax
    FROM merchant_profiles ORDER BY 1`;
  assert.deepEqual(
    profiles.map((row) => Object.values(row)),
    [
      ["acct_active", "ann", "Name of active_only", true, null, null],
      ["acct_both_live", "bob", "Name of both", true, "Bob GmbH", "DE1"],
      // Stripe's details describe the live account; the typed tax id was shared.
      ["acct_both_sandbox", "bob", "Name of both", false, null, "DE1"],
      ["acct_left_tax", "cat", "Name of left_tax", false, null, null],
      ["acct_parked", "ann", "Name of parked_only", false, null, null],
      // Still the owner's, with no app on it.
      ["acct_stale", "dan", "Name of mismatch", false, null, null],
      ["acct_used", "dan", "Name of mismatch", true, null, null],
    ],
  );

  await sql`DELETE FROM app_stripe_connect_accounts WHERE client_id = 'mismatch'`;
  await sql`DELETE FROM users WHERE id = 'dan'`;
  const left = await sql`SELECT 1 FROM merchant_profiles WHERE owner_user_id = 'dan'`;
  assert.equal(left.length, 0);
});

test("0070 leaves alone what was there before it, as on staging", async (t) => {
  const sql = await beforeMigration(t);
  const before0070 = FILES.slice(0, -1);
  await addApp(sql, "one", "ann", { account: "acct_x", livemode: true });
  await addApp(sql, "two", "ann", { account: "acct_x", livemode: true });
  await addApp(sql, "left_tax", "ann", { account: null, livemode: false, taxId: "DE1" });
  await park(sql, "left_tax", "acct_left_tax", true);
  await migrate(sql, before0070);

  await migrate(sql, FILES.slice(-1));

  assert.equal((await links(sql)).length, 3);
  const [profile] = await sql`
    SELECT supplier_tax_id AS tax FROM merchant_profiles
    WHERE stripe_connected_account_id = 'acct_left_tax'`;
  assert.equal(profile.tax, "DE1");
});

const CONFLICTS: Array<[string, RegExp, (sql: Sql) => Promise<void>]> = [
  [
    "apps of different owners share an account",
    /different owners share a Stripe account: acct_x/,
    async (sql) => {
      await addApp(sql, "one", "ann", { account: "acct_x", livemode: true });
      await addApp(sql, "two", "bob", { account: "acct_x", livemode: true });
    },
  ],
  [
    "an account is stored on both planes",
    /both live and sandbox: acct_x/,
    async (sql) => {
      await addApp(sql, "one", "ann", { account: "acct_x", livemode: true });
      await park(sql, "one", "acct_x", false);
    },
  ],
  [
    // Their flags can disagree, and 0068 has made them the same.
    "apps share an account",
    /apps share a Stripe account, .*: acct_x$/,
    async (sql) => {
      await addApp(sql, "one", "ann", { account: "acct_x", livemode: true });
      await addApp(sql, "two", "ann", { account: "acct_x", livemode: true });
    },
  ],
  [
    "apps sharing an account have different tax ids",
    /different tax ids: acct_x/,
    async (sql) => {
      await addApp(sql, "one", "ann", { account: "acct_x", livemode: true, taxId: "DE1" });
      await addApp(sql, "two", "ann", { account: "acct_x", livemode: true, taxId: "DE2" });
    },
  ],
];

for (const [name, message, seed] of CONFLICTS) {
  test(`the migration stops and changes nothing when ${name}`, async (t) => {
    const sql = await beforeMigration(t);
    await seed(sql);
    await assert.rejects(migrate(sql), message);
    await sql`ROLLBACK`;
    const [{ exists }] = await sql`
      SELECT to_regclass('merchant_profiles') IS NOT NULL
        AND to_regclass('merchant_profiles') <> to_regclass('public.merchant_profiles') AS exists`;
    assert.equal(exists, false);
  });
}
