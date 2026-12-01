/**
 * Which Drizzle migrations a database will get from a journal, and which it
 * never will.
 *
 * Drizzle's migrator records each applied migration as its journal `when`
 * (`created_at`) and the SHA-256 of its SQL file (`hash`). It then applies only
 * journal entries whose `when` is strictly greater than the newest `created_at`,
 * and skips older ones without an error. On a shared database (staging) that
 * strands a migration whenever another branch's newer migration got there first,
 * or when a migration file changed after it was applied.
 *
 * The plan anchors on the newest migration the database and the journal agree
 * on exactly (same `when` and hash). Disagreements at or below that point are
 * old history, such as a renumbered or edited migration, and are only reported.
 */
import { createHash } from "node:crypto";

/** One entry of `drizzle/meta/_journal.json`, with the hash of its SQL file. */
export type JournalEntry = { tag: string; when: number; hash: string };

/** One row of `drizzle.__drizzle_migrations`. */
export type AppliedMigration = { createdAt: number; hash: string };

export type MigrationPlan = {
  /** `when` of the newest migration applied exactly as in this journal, or null. */
  sharedUpTo: number | null;
  /** `created_at` of the newest applied migration, or null on an empty database. */
  newestApplied: number | null;
  /** Newer than everything applied: `db:migrate` will run these. */
  pending: JournalEntry[];
  /** Past the shared point but not newer than the newest applied: `db:migrate` skips these. */
  stranded: JournalEntry[];
  /** Applied past the shared point but not in this journal, such as another branch's migration. */
  foreign: AppliedMigration[];
  /** Entries at or below the shared point that the database records differently or not at all. */
  history: JournalEntry[];
};

/** The hash Drizzle records for a migration: SHA-256 of the SQL file's text. */
export function migrationHash(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

export function planMigrations(
  journal: readonly JournalEntry[],
  applied: readonly AppliedMigration[],
): MigrationPlan {
  const appliedKeys = new Set(applied.map((row) => `${row.createdAt}:${row.hash}`));
  const journalKeys = new Set(journal.map((entry) => `${entry.when}:${entry.hash}`));
  const isApplied = (entry: JournalEntry) => appliedKeys.has(`${entry.when}:${entry.hash}`);

  const exact = journal.filter(isApplied);
  const sharedUpTo = exact.length ? Math.max(...exact.map((entry) => entry.when)) : null;
  const newestApplied = applied.length
    ? Math.max(...applied.map((row) => row.createdAt))
    : null;
  const pastShared = (when: number) => sharedUpTo === null || when > sharedUpTo;

  const ahead = journal.filter((entry) => pastShared(entry.when));
  return {
    sharedUpTo,
    newestApplied,
    pending: ahead.filter((entry) => newestApplied === null || entry.when > newestApplied),
    stranded: ahead.filter((entry) => newestApplied !== null && entry.when <= newestApplied),
    foreign: applied.filter(
      (row) => pastShared(row.createdAt) && !journalKeys.has(`${row.createdAt}:${row.hash}`),
    ),
    history: journal.filter((entry) => !pastShared(entry.when) && !isApplied(entry)),
  };
}
