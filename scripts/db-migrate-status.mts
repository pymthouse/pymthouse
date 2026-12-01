/**
 * Report which Drizzle migrations DATABASE_URL has, which `db:migrate` will
 * apply, and which it would skip. Changes nothing.
 *
 * Exits 1 when a migration in this checkout is stranded: newer than the point
 * where the database and this journal agree, but not newer than the newest
 * migration the database has. Drizzle skips those silently (see
 * scripts/db-migrate.ts), so `db:migrate` would report success without applying
 * it. Fix it by giving the migration a journal `when` newer than the newest
 * applied one, and never edit a migration a shared database already has.
 */
import "./load-env-first";
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import {
  migrationHash,
  planMigrations,
  type AppliedMigration,
  type JournalEntry,
} from "../src/db/migration-plan";

const TAG = "[db:status]";

function readJournal(): JournalEntry[] {
  const folder = path.resolve(process.cwd(), "drizzle");
  const { entries } = JSON.parse(
    readFileSync(path.join(folder, "meta", "_journal.json"), "utf-8"),
  ) as { entries: { tag: string; when: number }[] };
  return entries.map(({ tag, when }) => ({
    tag,
    when,
    hash: migrationHash(readFileSync(path.join(folder, `${tag}.sql`), "utf-8")),
  }));
}

async function readApplied(databaseUrl: string): Promise<AppliedMigration[]> {
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const [{ present }] = await sql<{ present: boolean }[]>`
      select to_regclass('drizzle.__drizzle_migrations') is not null as present`;
    if (!present) return [];
    const rows = await sql<{ hash: string; created_at: string }[]>`
      select hash, created_at from drizzle.__drizzle_migrations`;
    return rows.map((row) => ({ hash: row.hash, createdAt: Number(row.created_at) }));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error(`${TAG} DATABASE_URL is not set.`);
    process.exit(1);
  }

  const journal = readJournal();
  const applied = await readApplied(databaseUrl);
  const plan = planMigrations(journal, applied);

  console.log(
    `${TAG} database has ${applied.length} migrations, newest when=${plan.newestApplied ?? "none"}; ` +
      `this checkout has ${journal.length}, agreeing up to when=${plan.sharedUpTo ?? "none"}`,
  );
  if (plan.history.length) {
    console.log(
      `${TAG} ${plan.history.length} older entries are recorded differently (renumbered or edited history); ignored`,
    );
  }
  for (const row of plan.foreign) {
    console.log(`${TAG} foreign   when=${row.createdAt} hash=${row.hash.slice(0, 12)}: not in this journal`);
  }
  for (const entry of plan.pending) {
    console.log(`${TAG} pending   ${entry.tag} (when=${entry.when})`);
  }
  for (const entry of plan.stranded) {
    console.log(`${TAG} stranded  ${entry.tag} (when=${entry.when}): db:migrate would skip it`);
  }
  if (!plan.pending.length && !plan.stranded.length) {
    console.log(`${TAG} up to date`);
  }

  if (plan.stranded.length) {
    console.error(
      `${TAG} ${plan.stranded.length} stranded migration(s): give each a journal \`when\` newer than ${plan.newestApplied}.`,
    );
    process.exit(1);
  }
}

try {
  await main();
} catch (err) {
  console.error(`${TAG} Error:`, err);
  process.exit(1);
}
