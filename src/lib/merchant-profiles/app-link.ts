/**
 * Which merchant profile an app uses on each Stripe plane
 * (`app_stripe_connect_accounts`), and which plane is active.
 *
 * Every change goes through `changeAppInside`. It locks the app's billing row,
 * so changes to one app run one after another, and brings the old columns up to
 * date before it commits.
 */
import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import { appBillingConfig, appStripeConnectAccounts } from "@/db/schema";
import {
  platformDefaultApplicationFeeBps,
  platformDefaultEndUserCap,
} from "@/lib/billing/platform-billing-defaults";
import type { StripeOnboardingMethod } from "@/lib/stripe/connect-accounts";
import type { ConnectDb } from "./account";
import {
  adoptLegacyAccounts,
  copyProfilesToLegacyColumns,
  type AppBillingRow,
} from "./legacy-columns";
import {
  ensureMerchantProfile,
  fillMissingTaxId,
  setAppProfile,
  type MerchantProfile,
} from "./profiles";

/** Lock the app's billing row, creating it when the app has none. */
async function lockAppBillingRow(
  exec: ConnectDb,
  appId: string,
): Promise<AppBillingRow> {
  await exec
    .insert(appBillingConfig)
    .values({
      id: uuidv4(),
      clientId: appId,
      endUserCap: platformDefaultEndUserCap(),
      applicationFeeBps: platformDefaultApplicationFeeBps(),
    })
    .onConflictDoNothing({ target: appBillingConfig.clientId });
  const [row] = await exec
    .select()
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, appId))
    .for("update")
    .limit(1);
  return row;
}

type AppChange<T> = (tx: ConnectDb, app: AppBillingRow) => Promise<T>;

async function changeAppInside<T>(
  tx: ConnectDb,
  appId: string,
  change: AppChange<T>,
): Promise<T> {
  const app = await lockAppBillingRow(tx, appId);
  await adoptLegacyAccounts(tx, app);
  const result = await change(tx, app);
  await copyProfilesToLegacyColumns(tx, appId);
  return result;
}

async function changeApp<T>(appId: string, change: AppChange<T>): Promise<T> {
  return db.transaction((tx) => changeAppInside(tx, appId, change));
}

/** Bring the app's old columns up to date with its profiles. */
export async function refreshAppConnect(
  tx: ConnectDb,
  appId: string,
): Promise<void> {
  await changeAppInside(tx, appId, async () => undefined);
}

/**
 * Make sure each account the app uses has a profile and a link. Older code can
 * have stored one without them.
 */
export async function ensureAppProfiles(appId: string): Promise<void> {
  await changeApp(appId, async () => undefined);
}

/**
 * Link the app to the account on that plane and make the plane active. Replaces
 * the plane's previous account.
 */
export async function linkAppToAccount(input: {
  appId: string;
  accountId: string;
  livemode: boolean;
  onboardingMethod: StripeOnboardingMethod;
}): Promise<MerchantProfile> {
  const { appId, accountId, livemode } = input;
  const link: AppChange<MerchantProfile> = async (tx, app) => {
    const profile = await ensureMerchantProfile(tx, {
      appId,
      accountId,
      livemode,
      initial: {
        stripeOnboardingMethod: input.onboardingMethod,
        // Typed before there was an account, or for the app's other plane.
        supplierTaxId: app.supplierTaxId,
      },
    });
    await setAppProfile(tx, appId, profile);
    await setActivePlane(tx, appId, livemode);
    return profile;
  };
  return db.transaction(async (tx) => {
    // First, because a profile is always locked before an app's billing row.
    await fillMissingTaxId(tx, accountId, appId);
    return changeAppInside(tx, appId, link);
  });
}

async function setActivePlane(
  tx: ConnectDb,
  appId: string,
  livemode: boolean,
): Promise<void> {
  await tx
    .update(appBillingConfig)
    .set({ stripeLivemode: livemode, updatedAt: new Date().toISOString() })
    .where(eq(appBillingConfig.clientId, appId));
}

/** Make `livemode` the app's active plane. False when it already was. */
export async function activateAppPlane(
  appId: string,
  livemode: boolean,
): Promise<boolean> {
  return changeApp(appId, async (tx, app) => {
    if (app.stripeLivemode === livemode) {
      return false;
    }
    await setActivePlane(tx, appId, livemode);
    return true;
  });
}

/**
 * Remove the app's link on its active plane (disconnect). The other plane, the
 * profile and the Stripe account are untouched.
 */
export async function disconnectActiveMerchantAccount(
  appId: string,
): Promise<void> {
  await changeApp(appId, async (tx, app) => {
    await tx
      .delete(appStripeConnectAccounts)
      .where(
        and(
          eq(appStripeConnectAccounts.clientId, appId),
          eq(appStripeConnectAccounts.livemode, app.stripeLivemode),
        ),
      );
  });
}
