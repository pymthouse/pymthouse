/**
 * A builder's starter credit (docs/adr-app-tenants.md, "Platform promo"): promo moved once, per plane,
 * from the platform grant into their own account. The amount is their owner billing override
 * (`starterIncludedUsdMicros`, set by customer service) or else the platform's setting ($5 by default);
 * $0 turns it off.
 *
 * It is granted on first use, after the request that used the account (a router token paid by their
 * account, a top-up), and to builders already using the platform by an admin batch. Only PymtHouse users
 * get it: agents of the platform default app are not builders.
 *
 * A payer whose OpenMeter wallet is being moved (an owner_wallet_migrations row on the plane) is settled
 * here: the migration decides their starter credit (migrationStarterCredit), capped by the trial they had
 * left, so moving never gives a builder more than they held.
 */
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig, appUsers, ownerWalletMigrations, platformPromoLedger, users } from "@/db/schema";
import { getOwnerBillingOverrides } from "@/lib/billing/owner-billing-config";
import { resolveBuilderStarterCredit } from "@/lib/billing/platform-owner-starter-default";
import { loadAppLivemode } from "@/lib/clearinghouse/authority";
import { clearinghouseBuilderAccountApp, type BuilderAccountApp } from "@/lib/clearinghouse/builder-account";
import { drawPlatformPromo, PlatformGrantError } from "@/lib/clearinghouse/platform-grant";
import { sanitizeForLog } from "@/lib/sanitize-for-log";

export type StarterCreditOutcome =
  | "granted"
  | "settled"
  | "off"
  | "not_builder"
  | "insufficient"
  | "unavailable"
  | "refused";

export type StarterCreditDeps = {
  /** The platform default app while builders' accounts are on the clearinghouse, else null. */
  builderApp: () => Promise<BuilderAccountApp | null>;
  isBuilder: (userId: string) => Promise<boolean>;
  ownerOverride: (userId: string) => Promise<bigint | null>;
  platformAmount: () => Promise<bigint>;
  draw: typeof drawPlatformPromo;
  /**
   * Whether the builder's starter credit on the app's plane is decided: applied, or left to the migration of
   * their OpenMeter wallet. One query, for every use.
   */
  settled: (app: BuilderAccountApp, userId: string) => Promise<boolean>;
  /** Builders using the default app (active members who are PymtHouse users) not settled on its plane. */
  ungranted: (app: BuilderAccountApp, limit: number) => Promise<string[]>;
};

async function ungrantedBuilders(app: BuilderAccountApp, limit: number): Promise<string[]> {
  const livemode = await loadAppLivemode(app.developerAppId);
  if (livemode === null) return [];
  const rows = await db
    .select({ userId: users.id })
    .from(appUsers)
    .innerJoin(users, eq(users.id, appUsers.externalUserId))
    .where(
      and(
        eq(appUsers.clientId, app.developerAppId),
        eq(appUsers.status, "active"),
        sql`not exists (select 1 from ${platformPromoLedger} where ${platformPromoLedger.kind} = 'starter' and ${platformPromoLedger.payerId} = ${appUsers.externalUserId} and ${platformPromoLedger.livemode} = ${livemode})`,
        sql`not exists (select 1 from ${ownerWalletMigrations} where ${ownerWalletMigrations.payerId} = ${appUsers.externalUserId} and ${ownerWalletMigrations.livemode} = ${livemode})`,
      ),
    )
    .orderBy(appUsers.createdAt)
    .limit(limit);
  return rows.map((row) => row.userId);
}

async function starterSettled(app: BuilderAccountApp, userId: string): Promise<boolean> {
  const [row] = await db
    .select({
      settled: sql<boolean>`exists (select 1 from ${platformPromoLedger} where ${platformPromoLedger.kind} = 'starter' and ${platformPromoLedger.payerId} = ${userId} and ${platformPromoLedger.livemode} = ${appBillingConfig.stripeLivemode} and ${platformPromoLedger.status} = 'applied')
        or exists (select 1 from ${ownerWalletMigrations} where ${ownerWalletMigrations.payerId} = ${userId} and ${ownerWalletMigrations.livemode} = ${appBillingConfig.stripeLivemode})`,
    })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, app.developerAppId))
    .limit(1);
  return row?.settled === true;
}

export const defaultStarterCreditDeps: StarterCreditDeps = {
  builderApp: clearinghouseBuilderAccountApp,
  settled: starterSettled,
  isBuilder: async (userId) =>
    (await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1)).length > 0,
  ownerOverride: async (userId) => {
    const micros = (await getOwnerBillingOverrides(userId))?.starterIncludedUsdMicros;
    return micros == null ? null : BigInt(micros);
  },
  platformAmount: async () => (await resolveBuilderStarterCredit()).builderStarterCreditUsdMicros,
  draw: drawPlatformPromo,
  ungranted: ungrantedBuilders,
};

const OUTCOME_OF: Partial<Record<PlatformGrantError["code"], StarterCreditOutcome>> = {
  insufficient_promo: "insufficient",
  refused: "refused",
};

/** The builder's starter amount: their owner override if set, else the platform's setting. */
export async function starterAmountFor(
  userId: string,
  deps: Pick<StarterCreditDeps, "ownerOverride" | "platformAmount"> = defaultStarterCreditDeps,
): Promise<bigint> {
  return (await deps.ownerOverride(userId)) ?? (await deps.platformAmount());
}

/**
 * The starter credit a payer gets when their OpenMeter wallet moves into their builder account: the
 * Starter trial they had left, up to the starter amount, so no one gains credit by moving. An agent gets
 * none.
 */
export async function migrationStarterCredit(
  payerId: string,
  trialUsdMicros: bigint,
  deps: Pick<StarterCreditDeps, "isBuilder" | "ownerOverride" | "platformAmount"> = defaultStarterCreditDeps,
): Promise<bigint> {
  if (!(await deps.isBuilder(payerId))) return 0n;
  const amount = await starterAmountFor(payerId, deps);
  if (amount <= 0n) return 0n;
  return trialUsdMicros < amount ? trialUsdMicros : amount;
}

/** Grant the builder's starter credit unless it is settled on the platform grant's plane. */
export async function grantStarterCredit(
  userId: string,
  deps: StarterCreditDeps = defaultStarterCreditDeps,
): Promise<StarterCreditOutcome> {
  const app = await deps.builderApp();
  if (!app) return "unavailable";
  return grantTo(app, userId, deps);
}

async function grantTo(app: BuilderAccountApp, userId: string, deps: StarterCreditDeps): Promise<StarterCreditOutcome> {
  if (await deps.settled(app, userId)) return "settled";
  if (!(await deps.isBuilder(userId))) return "not_builder";
  const amountUsdMicros = await starterAmountFor(userId, deps);
  if (amountUsdMicros <= 0n) return "off";
  try {
    await deps.draw({ kind: "starter", payerId: userId, amountUsdMicros });
    return "granted";
  } catch (err) {
    if (!(err instanceof PlatformGrantError)) throw err;
    return OUTCOME_OF[err.code] ?? "unavailable";
  }
}

/**
 * After a request paid by an account in the platform default app: grant its builder their starter credit.
 * Never throws; a builder who misses it now gets it on a later use or from the admin batch.
 */
export async function grantStarterCreditOnUse(
  payer: { developerAppId: string; externalUserId: string },
  deps: StarterCreditDeps = defaultStarterCreditDeps,
): Promise<void> {
  try {
    const app = await deps.builderApp();
    if (app?.developerAppId !== payer.developerAppId) return;
    const outcome = await grantTo(app, payer.externalUserId, deps);
    if (outcome === "insufficient" || outcome === "refused") {
      console.warn("starter-credit: not granted on use:", outcome);
    }
  } catch (err) {
    console.error("starter-credit: grant on use failed:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
  }
}

export type StarterCreditBatch = { granted: number; skipped: number; stoppedBy: StarterCreditOutcome | null };

/**
 * Grant starter credit to builders already using the platform who have none, oldest first. Stops at the
 * first builder the promo cannot cover, or the clearinghouse cannot be reached, so it never runs on.
 */
export async function grantMissingStarterCredits(
  limit: number,
  deps: StarterCreditDeps = defaultStarterCreditDeps,
): Promise<StarterCreditBatch> {
  const app = await deps.builderApp();
  if (!app) return { granted: 0, skipped: 0, stoppedBy: "unavailable" };
  const batch: StarterCreditBatch = { granted: 0, skipped: 0, stoppedBy: null };
  for (const userId of await deps.ungranted(app, limit)) {
    const outcome = await grantTo(app, userId, deps);
    if (outcome === "granted") batch.granted += 1;
    else if (outcome === "settled" || outcome === "off" || outcome === "not_builder" || outcome === "refused") {
      batch.skipped += 1;
    }
    else {
      batch.stoppedBy = outcome;
      break;
    }
  }
  return batch;
}
