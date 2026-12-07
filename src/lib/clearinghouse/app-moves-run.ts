/**
 * The operator run that moves apps off OpenMeter (docs/adr-app-tenants.md, "Moving an app"), started by a
 * person (`scripts/clearinghouse-move-apps.ts`) and watched while it runs. Nothing runs it on a schedule.
 *
 * Applied, it moves each app named, then every user of each app that moved (waiting out the quiet period
 * and retrying what may pass), then checks each user's OpenMeter credit again. Without `apply` it only
 * reads: each app's preview and each user's credit next to their move's row. Every step is a row that
 * answers as it is when repeated, so the run can be repeated at any time; repeated without `apply` after a
 * move, it is the check: credit that reached OpenMeter after a user's figures were frozen is listed for an
 * operator.
 */
import { auditAppMove, auditAppUserBalanceMove } from "@/lib/billing/app-migration-audit";
import { migrateApp, type AppMigrationResult } from "@/lib/clearinghouse/app-migration";
import {
  drizzleAppUserBalanceMigrationStore,
  migrateAppUserBalance,
  type AppUserBalanceMigrationResult,
} from "@/lib/clearinghouse/app-user-balance-migration";

/** How many times an app's move is tried in one run while it answers `retry`. */
const APP_ATTEMPTS = 3;
/** How many passes over users still `waiting` or `retry`, before the run reports them as they are. */
const USER_PASSES = 8;
/** The pause before a user's `retry`, or a wait that names no time. */
const RECHECK_MS = 60_000;

export type AppMovesRunDeps = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  moveApp: (appId: string, apply: boolean) => Promise<AppMigrationResult>;
  /** The app's users, by external id: the ones its move enrols. */
  usersOf: (appId: string) => Promise<string[]>;
  moveUser: (appId: string, externalUserId: string, apply: boolean) => Promise<AppUserBalanceMigrationResult>;
};

export type UserMove = { appId: string; externalUserId: string; result: AppUserBalanceMigrationResult };

/** A completed move whose OpenMeter credit grew after its figures were frozen: an operator moves the rest. */
export type LateCredit = {
  appId: string;
  externalUserId: string;
  frozenPaidUsdMicros: bigint;
  paidUsdMicros: bigint;
  pendingUsdMicros: bigint;
};

export type AppMovesReport = {
  apps: { appId: string; result: AppMigrationResult }[];
  /** Each user's last answer: their move applied, or their preview in a dry run. */
  users: UserMove[];
  lateCredit: LateCredit[];
};

async function moveAppWithRetries(appId: string, deps: AppMovesRunDeps): Promise<AppMigrationResult> {
  let result = await deps.moveApp(appId, true);
  for (let attempt = 1; attempt < APP_ATTEMPTS && result.status === "retry"; attempt += 1) {
    await deps.sleep(RECHECK_MS);
    result = await deps.moveApp(appId, true);
  }
  return result;
}

/** When a user's move should be tried again, or null when it is finished for this run. */
function dueAt(result: AppUserBalanceMigrationResult, now: Date): Date | null {
  if (result.status === "waiting") return result.until ?? new Date(now.getTime() + RECHECK_MS);
  if (result.status === "retry") return new Date(now.getTime() + RECHECK_MS);
  return null;
}

async function moveUsers(users: { appId: string; externalUserId: string }[], deps: AppMovesRunDeps) {
  const last = new Map<string, UserMove>();
  let open = users;
  for (let pass = 0; pass < USER_PASSES && open.length > 0; pass += 1) {
    const due: { user: (typeof users)[number]; at: Date }[] = [];
    for (const user of open) {
      const result = await deps.moveUser(user.appId, user.externalUserId, true);
      last.set(`${user.appId}|${user.externalUserId}`, { ...user, result });
      const at = dueAt(result, deps.now());
      if (at) due.push({ user, at });
    }
    open = due.map((entry) => entry.user);
    if (open.length > 0 && pass + 1 < USER_PASSES) {
      const next = Math.min(...due.map((entry) => entry.at.getTime()));
      await deps.sleep(Math.max(0, next - deps.now().getTime()));
    }
  }
  return [...last.values()];
}

function lateCreditOf(move: UserMove): LateCredit | null {
  const { result } = move;
  if (result.status !== "preview" || result.migration?.status !== "completed" || result.wallet.kind !== "read") {
    return null;
  }
  const frozenPaidUsdMicros = result.migration.paidUsdMicros ?? 0n;
  const { paidUsdMicros, pendingUsdMicros } = result.wallet;
  if (paidUsdMicros <= frozenPaidUsdMicros && pendingUsdMicros === 0n) return null;
  return { appId: move.appId, externalUserId: move.externalUserId, frozenPaidUsdMicros, paidUsdMicros, pendingUsdMicros };
}

async function previewUsers(users: { appId: string; externalUserId: string }[], deps: AppMovesRunDeps) {
  const previews: UserMove[] = [];
  for (const user of users) {
    previews.push({ ...user, result: await deps.moveUser(user.appId, user.externalUserId, false) });
  }
  return previews;
}

async function usersOfApps(appIds: string[], deps: AppMovesRunDeps) {
  const users: { appId: string; externalUserId: string }[] = [];
  for (const appId of appIds) {
    for (const externalUserId of await deps.usersOf(appId)) users.push({ appId, externalUserId });
  }
  return users;
}

export async function runAppMoves(
  options: { appIds: string[]; apply: boolean },
  deps: AppMovesRunDeps,
): Promise<AppMovesReport> {
  const apps: AppMovesReport["apps"] = [];
  for (const appId of options.appIds) {
    apps.push({ appId, result: options.apply ? await moveAppWithRetries(appId, deps) : await deps.moveApp(appId, false) });
  }
  // Applied, only the users of apps whose move completed; a dry run reads every app's users.
  const readable = apps
    .filter(({ result }) => (options.apply ? result.status === "completed" : result.status !== "blocked"))
    .map(({ appId }) => appId);
  const users = await usersOfApps(readable, deps);
  const moved = options.apply ? await moveUsers(users, deps) : [];
  const previews = await previewUsers(users, deps);
  const lateCredit = previews.map(lateCreditOf).filter((late): late is LateCredit => late !== null);
  return { apps, users: options.apply ? moved : previews, lateCredit };
}

/**
 * The run's defaults, as the admin routes do it: `adminId` (a PymtHouse admin) is recorded on each app's
 * move as who started it, and each applied step is audited under them.
 */
export function defaultAppMovesRunDeps(adminId: string): AppMovesRunDeps {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    moveApp: async (appId, apply) => {
      const result = await migrateApp(appId, { apply, adminId });
      if (apply) await auditAppMove(adminId, appId, result);
      return result;
    },
    usersOf: (appId) => drizzleAppUserBalanceMigrationStore.usersOf(appId),
    moveUser: async (appId, externalUserId, apply) => {
      const result = await migrateAppUserBalance(appId, externalUserId, { apply });
      if (apply) await auditAppUserBalanceMove(adminId, appId, externalUserId, result);
      return result;
    },
  };
}
