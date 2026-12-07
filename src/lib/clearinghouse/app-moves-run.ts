/**
 * The operator run that moves apps off OpenMeter (docs/adr-app-tenants.md, "Moving an app"), started by a
 * person (`scripts/clearinghouse-move-apps.ts`) and watched while it runs. Nothing runs it on a schedule.
 *
 * Applied, it moves each app named whose users pay it (an app billed to its owner waits for its owner's
 * wallet move, and is skipped), then every user of each app that moved, waiting out the quiet period and
 * retrying what may pass, then checks each user's OpenMeter credit again. Without `apply` it only reads:
 * each app's preview and each user's credit next to their move's row. Every step is a row that answers as
 * it is when repeated, so the run can be repeated at any time; repeated without `apply` after a move, it is
 * the check: credit that reached OpenMeter after a user's figures were frozen is listed for an operator.
 */
import { auditAppMove, auditAppUserBalanceMove } from "@/lib/billing/app-migration-audit";
import { findAdminUser } from "@/lib/admin-auth";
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
/** The pause before a `retry`, or a wait that names no time. */
export const RECHECK_MS = 60_000;

export type AppMovesRunDeps = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  isAdmin: (userId: string) => Promise<boolean>;
  /** `adminId` is recorded on an applied move as who started it, and audited. */
  moveApp: (appId: string, apply: boolean, adminId: string) => Promise<AppMigrationResult>;
  /** The app's users, by external id: the ones its move enrols. */
  usersOf: (appId: string) => Promise<string[]>;
  moveUser: (
    appId: string,
    externalUserId: string,
    apply: boolean,
    adminId: string,
  ) => Promise<AppUserBalanceMigrationResult>;
};

export class AppMovesRunError extends Error {}

export type AppMoveOutcome = AppMigrationResult | { status: "skipped"; reason: "billed_to_owner" };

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
  apps: { appId: string; result: AppMoveOutcome }[];
  /** Each user's last answer: their move applied, or their preview in a dry run. */
  users: UserMove[];
  lateCredit: LateCredit[];
  /** Completed moves whose OpenMeter credit could not be read, so were not checked: run the check again. */
  unchecked: { appId: string; externalUserId: string; detail: string }[];
};

type AppUser = { appId: string; externalUserId: string };

async function moveAppApplied(appId: string, adminId: string, deps: AppMovesRunDeps): Promise<AppMoveOutcome> {
  const preview = await deps.moveApp(appId, false, adminId);
  if (preview.status === "blocked") return preview;
  if (preview.status === "preview" && preview.app.billingMode !== "merchant") {
    return { status: "skipped", reason: "billed_to_owner" };
  }
  return applyAppMove(appId, adminId, deps);
}

/** Apply the app's move, trying again a minute later while it answers `retry`. */
export async function applyAppMove(
  appId: string,
  adminId: string,
  deps: Pick<AppMovesRunDeps, "moveApp" | "sleep">,
): Promise<AppMigrationResult> {
  let result = await deps.moveApp(appId, true, adminId);
  for (let attempt = 1; attempt < APP_ATTEMPTS && result.status === "retry"; attempt += 1) {
    await deps.sleep(RECHECK_MS);
    result = await deps.moveApp(appId, true, adminId);
  }
  return result;
}

/** When a user's move should be tried again, or null when it is finished for this run. */
function dueAt(result: AppUserBalanceMigrationResult, now: Date): Date | null {
  if (result.status === "waiting") return result.until ?? new Date(now.getTime() + RECHECK_MS);
  if (result.status === "retry") return new Date(now.getTime() + RECHECK_MS);
  return null;
}

async function moveUsers(users: AppUser[], adminId: string, deps: AppMovesRunDeps): Promise<UserMove[]> {
  const last = new Map<string, UserMove>();
  let open = users;
  for (let pass = 0; pass < USER_PASSES && open.length > 0; pass += 1) {
    const due: { user: AppUser; at: Date }[] = [];
    for (const user of open) {
      const result = await deps.moveUser(user.appId, user.externalUserId, true, adminId);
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

function check(previews: UserMove[]): Pick<AppMovesReport, "lateCredit" | "unchecked"> {
  const lateCredit: LateCredit[] = [];
  const unchecked: AppMovesReport["unchecked"] = [];
  for (const { appId, externalUserId, result } of previews) {
    if (result.status !== "preview" || result.migration?.status !== "completed") continue;
    const { wallet } = result;
    if (wallet.kind === "unreadable") unchecked.push({ appId, externalUserId, detail: wallet.detail });
    if (wallet.kind !== "read") continue;
    const frozenPaidUsdMicros = result.migration.paidUsdMicros ?? 0n;
    if (wallet.paidUsdMicros > frozenPaidUsdMicros || wallet.pendingUsdMicros > 0n) {
      const { paidUsdMicros, pendingUsdMicros } = wallet;
      lateCredit.push({ appId, externalUserId, frozenPaidUsdMicros, paidUsdMicros, pendingUsdMicros });
    }
  }
  return { lateCredit, unchecked };
}

export async function runAppMoves(
  options: { appIds: string[]; apply: boolean; adminId: string },
  deps: AppMovesRunDeps,
): Promise<AppMovesReport> {
  const { apply, adminId } = options;
  if (!(await deps.isAdmin(adminId))) throw new AppMovesRunError(`${adminId} is not a PymtHouse admin`);

  const apps: AppMovesReport["apps"] = [];
  for (const appId of options.appIds) {
    apps.push({ appId, result: apply ? await moveAppApplied(appId, adminId, deps) : await deps.moveApp(appId, false, adminId) });
  }
  // Applied, only the users of apps whose move completed; a dry run reads every app's users.
  const readable = apps
    .filter(({ result }) => (apply ? result.status === "completed" : result.status !== "blocked"))
    .map(({ appId }) => appId);
  const users: AppUser[] = [];
  for (const appId of readable) {
    for (const externalUserId of await deps.usersOf(appId)) users.push({ appId, externalUserId });
  }
  const moved = apply ? await moveUsers(users, adminId, deps) : [];
  const previews: UserMove[] = [];
  for (const user of users) {
    previews.push({ ...user, result: await deps.moveUser(user.appId, user.externalUserId, false, adminId) });
  }
  return { apps, users: apply ? moved : previews, ...check(previews) };
}

const FINISHED_APP = new Set<AppMoveOutcome["status"]>(["completed", "skipped", "preview"]);
const FINISHED_USER = new Set<AppUserBalanceMigrationResult["status"]>(["completed", "nothing_to_move", "preview"]);

/** How many entries in the report a person has to look at: anything not finished, late or unchecked. */
export function needsAttention(report: AppMovesReport): number {
  return (
    report.apps.filter(({ result }) => !FINISHED_APP.has(result.status)).length +
    report.users.filter(({ result }) => !FINISHED_USER.has(result.status)).length +
    report.lateCredit.length +
    report.unchecked.length
  );
}

/** The run's defaults, as the admin routes do it: each applied step is audited under the admin. */
export const defaultAppMovesRunDeps: AppMovesRunDeps = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isAdmin: async (userId) => (await findAdminUser(userId)) !== null,
  moveApp: async (appId, apply, adminId) => {
    const result = await migrateApp(appId, { apply, adminId });
    if (apply) await auditAppMove(adminId, appId, result);
    return result;
  },
  usersOf: (appId) => drizzleAppUserBalanceMigrationStore.usersOf(appId),
  moveUser: async (appId, externalUserId, apply, adminId) => {
    const result = await migrateAppUserBalance(appId, externalUserId, { apply });
    if (apply) await auditAppUserBalanceMove(adminId, appId, externalUserId, result);
    return result;
  },
};
