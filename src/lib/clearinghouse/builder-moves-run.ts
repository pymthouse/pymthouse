/**
 * The operator run that moves the platform default app and its builders off OpenMeter (docs/adr-app-tenants.md,
 * "Moving an owner"), started by a person (`scripts/clearinghouse-move-builders.ts`) and watched while it runs.
 * Nothing runs it on a schedule. It is the builders' half of the move; `app-moves-run.ts` moves merchant apps
 * and their users, and runs first for any builder who owns one.
 *
 * Applied, in order:
 *   1. The default app: put it on the plane the operator names (only while it is still on OpenMeter: a move
 *      started on one plane is never carried to the other), flip it to the clearinghouse, enrol every builder
 *      and agent for their wallet's move, and fund the platform grant's promo when asked. The flip and the
 *      enrolment run in one sitting, so no existing builder is given new-builder starter credit in between.
 *   2. Each builder's own apps still on OpenMeter, billed to them: flipped. A merchant app is left to the app
 *      run, and its owner's wallet waits for it.
 *   3. Each builder's wallet, in passes: the first applied call starts its quiet period, a later pass freezes
 *      it, credits the builder account and checks it again. `retry` and a pending payment are tried again a
 *      minute later; a short promo waits for an operator to fund it.
 *
 * Without `apply` it only reads. Every step is a row that answers as it is when repeated, so the run can be
 * repeated at any time.
 */
import { and, eq, ne } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps } from "@/db/schema";
import { auditDefaultAppMove, auditOwnerWalletEnrol, auditOwnerWalletMove } from "@/lib/billing/app-migration-audit";
import { auditPlatformGrantFund } from "@/lib/billing/platform-promo-audit";
import {
  applyAppMove,
  defaultAppMovesRunDeps,
  RECHECK_MS,
  type AppMovesRunDeps,
} from "@/lib/clearinghouse/app-moves-run";
import type { AppMigrationResult } from "@/lib/clearinghouse/app-migration";
import { loadAppBalanceBinding, loadAppLivemode, setAppBalanceBinding } from "@/lib/clearinghouse/authority";
import { builderAccountApp } from "@/lib/clearinghouse/builder-account";
import { fundPlatformGrant, PlatformGrantError } from "@/lib/clearinghouse/platform-grant";
import type { PromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";
import {
  drizzleWalletMigrationStore,
  enrolOwnerWallets,
  migrateOwnerWallet,
  type WalletMigrationResult,
} from "@/lib/clearinghouse/wallet-migration";

/** How many passes over wallets still waiting or retrying, before the run reports them as they are. */
const WALLET_PASSES = 8;

export type DefaultAppState = { appId: string; onClearinghouse: boolean; livemode: boolean | null };

export type EnrolOutcome = { status: "enrolled"; count: number } | { status: "blocked"; reason: string };

export type PromoOutcome = { status: "funded"; entry: PromoEntry } | { status: "failed"; detail: string };

export type BuilderMovesRunDeps = Pick<AppMovesRunDeps, "now" | "sleep" | "isAdmin" | "moveApp"> & {
  defaultApp: () => Promise<DefaultAppState | null>;
  /** Put the default app on the plane. Called only while it is on OpenMeter. */
  setPlane: (appId: string, livemode: boolean, adminId: string) => Promise<void>;
  /** Switch the default app's balance authority to the clearinghouse. */
  flip: (appId: string, livemode: boolean, adminId: string) => Promise<void>;
  enrol: (adminId: string) => Promise<EnrolOutcome>;
  fundPromo: (input: { amountUsdMicros: bigint; key: string; adminId: string }) => Promise<PromoOutcome>;
  /** Builders and agents whose wallet move on the plane is enrolled or snapshotted. */
  unfinishedPayers: (livemode: boolean) => Promise<string[]>;
  /** The payer's apps still on OpenMeter, the default app aside. */
  appsOnOpenMeter: (payerId: string) => Promise<string[]>;
  moveWallet: (payerId: string, apply: boolean, adminId: string) => Promise<WalletMigrationResult>;
};

export class BuilderMovesRunError extends Error {}

export type DefaultAppStep =
  | { status: "blocked"; reason: "no_default_app" | "on_other_plane" | "not_enrolled"; detail?: string }
  /** A dry run: the default app as it is, and what an applied run would change. */
  | { status: "preview"; state: DefaultAppState; setsPlane: boolean; flips: boolean }
  | { status: "moved"; state: DefaultAppState; enrolled: number; promo: PromoOutcome | null };

export type BuilderAppOutcome = AppMigrationResult | { status: "skipped"; reason: "merchant_app" };

export type BuilderMovesReport = {
  defaultApp: DefaultAppStep;
  apps: { payerId: string; appId: string; result: BuilderAppOutcome }[];
  /** Each payer's last answer: their wallet's move applied, or its preview in a dry run. */
  wallets: { payerId: string; result: WalletMigrationResult }[];
};

export type BuilderMovesOptions = {
  apply: boolean;
  adminId: string;
  /** The default app's plane: true for live. */
  livemode: boolean;
  /** The payers to move; null for every unfinished one. */
  payerIds: string[] | null;
  promo: { amountUsdMicros: bigint; key: string } | null;
};

async function moveDefaultApp(options: BuilderMovesOptions, deps: BuilderMovesRunDeps): Promise<DefaultAppStep> {
  const state = await deps.defaultApp();
  if (!state) return { status: "blocked", reason: "no_default_app" };
  const setsPlane = !state.onClearinghouse && state.livemode !== options.livemode;
  if (state.onClearinghouse && state.livemode !== options.livemode) {
    return { status: "blocked", reason: "on_other_plane", detail: `the default app is on the clearinghouse on livemode=${state.livemode}` };
  }
  if (!options.apply) return { status: "preview", state, setsPlane, flips: !state.onClearinghouse };

  if (setsPlane) await deps.setPlane(state.appId, options.livemode, options.adminId);
  if (!state.onClearinghouse) await deps.flip(state.appId, options.livemode, options.adminId);
  const enrolled = await deps.enrol(options.adminId);
  if (enrolled.status !== "enrolled") return { status: "blocked", reason: "not_enrolled", detail: enrolled.reason };
  const promo = options.promo ? await deps.fundPromo({ ...options.promo, adminId: options.adminId }) : null;
  const moved: DefaultAppState = { appId: state.appId, onClearinghouse: true, livemode: options.livemode };
  return { status: "moved", state: moved, enrolled: enrolled.count, promo };
}

/** Flip the payer's own apps; answers whether every one is off OpenMeter, so their wallet may move. */
async function moveOwnApps(
  payerId: string,
  options: BuilderMovesOptions,
  deps: BuilderMovesRunDeps,
  apps: BuilderMovesReport["apps"],
): Promise<boolean> {
  let ready = true;
  for (const appId of await deps.appsOnOpenMeter(payerId)) {
    const preview = await deps.moveApp(appId, false, options.adminId);
    let result: BuilderAppOutcome = preview;
    if (preview.status === "preview" && preview.app.billingMode === "merchant") {
      result = { status: "skipped", reason: "merchant_app" };
    } else if (options.apply && preview.status === "preview") {
      result = await applyAppMove(appId, options.adminId, deps);
    }
    if (result.status !== "completed") ready = false;
    apps.push({ payerId, appId, result });
  }
  return ready;
}

/** When a wallet's move should be tried again, or null when it is finished for this run. */
function dueAt(result: WalletMigrationResult, now: Date): Date | null {
  const recheck = new Date(now.getTime() + RECHECK_MS);
  if (result.status === "retry") return recheck;
  if (result.status !== "waiting") return null;
  // A short promo passes only when a person funds it.
  if (result.reason === "promo_short") return null;
  return result.until ?? recheck;
}

async function moveWallets(payerIds: string[], adminId: string, deps: BuilderMovesRunDeps): Promise<BuilderMovesReport["wallets"]> {
  const last = new Map<string, WalletMigrationResult>();
  let open = payerIds;
  for (let pass = 0; pass < WALLET_PASSES && open.length > 0; pass += 1) {
    const due: { payerId: string; at: Date }[] = [];
    for (const payerId of open) {
      const result = await deps.moveWallet(payerId, true, adminId);
      last.set(payerId, result);
      const at = dueAt(result, deps.now());
      if (at) due.push({ payerId, at });
    }
    open = due.map((entry) => entry.payerId);
    if (open.length > 0 && pass + 1 < WALLET_PASSES) {
      const next = Math.min(...due.map((entry) => entry.at.getTime()));
      await deps.sleep(Math.max(0, next - deps.now().getTime()));
    }
  }
  return [...last].map(([payerId, result]) => ({ payerId, result }));
}

export async function runBuilderMoves(options: BuilderMovesOptions, deps: BuilderMovesRunDeps): Promise<BuilderMovesReport> {
  if (!(await deps.isAdmin(options.adminId))) throw new BuilderMovesRunError(`${options.adminId} is not a PymtHouse admin`);

  const defaultApp = await moveDefaultApp(options, deps);
  const report: BuilderMovesReport = { defaultApp, apps: [], wallets: [] };
  if (defaultApp.status === "blocked") return report;
  // Before the flip every wallet's preview is refused, so a dry run stops at the default app.
  if (defaultApp.status === "preview" && !defaultApp.state.onClearinghouse) return report;

  const payerIds = options.payerIds ?? (await deps.unfinishedPayers(options.livemode));
  const ready: string[] = [];
  for (const payerId of payerIds) {
    if (await moveOwnApps(payerId, options, deps, report.apps)) ready.push(payerId);
  }
  if (options.apply) {
    report.wallets = await moveWallets(ready, options.adminId, deps);
  } else {
    for (const payerId of payerIds) {
      report.wallets.push({ payerId, result: await deps.moveWallet(payerId, false, options.adminId) });
    }
  }
  return report;
}

const FINISHED_APP = new Set<BuilderAppOutcome["status"]>(["completed", "preview"]);
const FINISHED_WALLET = new Set<WalletMigrationResult["status"]>(["completed", "no_wallet", "preview"]);

/** How many entries in the report a person has to look at: anything blocked, skipped or not finished. */
export function builderMovesNeedingAttention(report: BuilderMovesReport): number {
  const promoFailed = report.defaultApp.status === "moved" && report.defaultApp.promo?.status === "failed";
  return (
    (report.defaultApp.status === "blocked" || promoFailed ? 1 : 0) +
    report.apps.filter(({ result }) => !FINISHED_APP.has(result.status)).length +
    report.wallets.filter(({ result }) => !FINISHED_WALLET.has(result.status)).length
  );
}

/** The note on the promo the run funds, in the platform promo ledger. */
const PROMO_NOTE = "Builders' credit moved off OpenMeter";
const PAYER_PAGE = 500;

async function unfinishedPayers(livemode: boolean): Promise<string[]> {
  const payers: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await drizzleWalletMigrationStore.unfinished(livemode, PAYER_PAGE, after);
    payers.push(...page.map((row) => row.payerId));
    if (page.length < PAYER_PAGE) return payers;
    after = page.at(-1)?.payerId ?? null;
  }
}

/** The run's defaults, as the admin routes do it: each applied step is audited under the admin. */
export const defaultBuilderMovesRunDeps: BuilderMovesRunDeps = {
  now: defaultAppMovesRunDeps.now,
  sleep: defaultAppMovesRunDeps.sleep,
  isAdmin: defaultAppMovesRunDeps.isAdmin,
  moveApp: defaultAppMovesRunDeps.moveApp,
  defaultApp: async () => {
    const app = await builderAccountApp();
    if (!app) return null;
    const binding = await loadAppBalanceBinding(app.developerAppId);
    return {
      appId: app.developerAppId,
      onClearinghouse: binding?.authority === "m4",
      livemode: await loadAppLivemode(app.developerAppId),
    };
  },
  setPlane: async (appId, livemode, adminId) => {
    // The default app has no Connect account: the switch only records the plane.
    const { switchMerchantConnectPlane } = await import(
      "@/lib/merchant-profiles/plane-switch"
    );
    await switchMerchantConnectPlane({ clientId: appId, livemode });
    await auditDefaultAppMove(adminId, appId, { kind: "plane", livemode });
  },
  flip: async (appId, livemode, adminId) => {
    await setAppBalanceBinding(appId, { authority: "m4" });
    await auditDefaultAppMove(adminId, appId, { kind: "flip", livemode });
  },
  enrol: async (adminId) => {
    const result = await enrolOwnerWallets(adminId);
    await auditOwnerWalletEnrol(adminId, result);
    return result;
  },
  fundPromo: async ({ amountUsdMicros, key, adminId }) => {
    const fund = { amountUsdMicros, note: PROMO_NOTE };
    try {
      const entry = await fundPlatformGrant({ ...fund, key, adminId });
      await auditPlatformGrantFund(adminId, fund, { entryId: entry.id, livemode: entry.livemode });
      return { status: "funded", entry };
    } catch (err) {
      if (!(err instanceof PlatformGrantError)) throw err;
      await auditPlatformGrantFund(adminId, fund, { error: err.message });
      return { status: "failed", detail: err.message };
    }
  },
  unfinishedPayers,
  appsOnOpenMeter: async (payerId) =>
    (
      await db
        .select({ id: developerApps.id })
        .from(developerApps)
        .where(
          and(
            eq(developerApps.ownerId, payerId),
            eq(developerApps.isPlatformDefault, 0),
            ne(developerApps.balanceAuthority, "m4"),
          ),
        )
    ).map((row) => row.id),
  moveWallet: async (payerId, apply, adminId) => {
    const result = await migrateOwnerWallet(payerId, { apply, adminId });
    if (apply) await auditOwnerWalletMove(adminId, payerId, result);
    return result;
  },
};
