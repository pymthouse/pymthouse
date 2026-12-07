/**
 * Carries on every move off OpenMeter that has a step left, for the scheduled run
 * (`/api/internal/clearinghouse/migrations`): first the apps (app-migration.ts), then their users'
 * balances (app-user-balance-migration.ts). Each runs page after page until none is left or the time
 * budget is spent, so a page of users still waiting never hides the users after it; the next run starts
 * again from the first page.
 */
import { migrateUnfinishedApps } from "@/lib/clearinghouse/app-migration";
import {
  drizzleAppUserBalanceMigrationStore,
  migrateUnfinishedAppUserBalances,
} from "@/lib/clearinghouse/app-user-balance-migration";

const APP_PAGE = 10;
/** Each user can take a few Konnect and clearinghouse calls: a page must finish well after the budget. */
const USER_PAGE = 10;

/** A page of moves carried on: what the run counts, and where the next page starts (null: the last). */
export type MigrationPage = { results: { result: { status: string } }[]; next: string | null };

type PageOf = (input: { limit: number; after: string | null }) => Promise<MigrationPage>;

export type MigrationRunDeps = {
  apps: PageOf;
  users: PageOf;
  /** How many moves wait for an operator now, whenever they were parked. */
  parked: () => Promise<number>;
  nowMs: () => number;
};

/** How many moves ended each way, by status, and whether every page was reached. */
export type MigrationRunSummary = {
  apps: Record<string, number>;
  users: Record<string, number>;
  /** Users whose move a person must decide: every one waiting now, not only this run's. */
  needsOperator: number;
  /** False when the time budget ran out before the last page. */
  finished: boolean;
};

async function drain(
  page: (after: string | null) => Promise<MigrationPage>,
  counts: Record<string, number>,
  outOfTime: () => boolean,
): Promise<boolean> {
  let after: string | null = null;
  do {
    if (outOfTime()) return false;
    const batch = await page(after);
    for (const { result } of batch.results) counts[result.status] = (counts[result.status] ?? 0) + 1;
    after = batch.next;
  } while (after !== null);
  return true;
}

export async function carryOnMigrations(
  input: { budgetMs: number },
  deps: MigrationRunDeps = defaultMigrationRunDeps,
): Promise<MigrationRunSummary> {
  const deadline = deps.nowMs() + input.budgetMs;
  const outOfTime = () => deps.nowMs() >= deadline;
  const apps: Record<string, number> = {};
  const users: Record<string, number> = {};
  const appsDone = await drain((after) => deps.apps({ limit: APP_PAGE, after }), apps, outOfTime);
  const usersDone = await drain((after) => deps.users({ limit: USER_PAGE, after }), users, outOfTime);
  return { apps, users, needsOperator: await deps.parked(), finished: appsDone && usersDone };
}

const defaultMigrationRunDeps: MigrationRunDeps = {
  apps: ({ limit, after }) => migrateUnfinishedApps({ limit, after, adminId: null }),
  users: (input) => migrateUnfinishedAppUserBalances(input),
  parked: () => drizzleAppUserBalanceMigrationStore.countNeedingOperator(),
  nowMs: () => Date.now(),
};
