/**
 * The account, flags and supplier columns on `app_billing_config` and
 * `app_stripe_connect_accounts`, from before merchant profiles.
 *
 * Readers still use them, and code older than merchant profiles still writes
 * them: production runs it while a deploy finishes or after a rollback, and
 * staging whenever an older branch is deployed. So for one release every change
 * takes in what older code wrote, then copies the profiles back. Delete this
 * file together with the columns, once `account.ts` reads profiles.
 */
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db/index";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";
import {
  ensureMerchantProfile,
  setAppProfile,
  type MerchantProfile,
} from "./profiles";

export type AppBillingRow = typeof appBillingConfig.$inferSelect;

async function appLinks(exec: ConnectDb, appId: string) {
  return exec
    .select({ link: appStripeConnectAccounts, profile: merchantProfiles })
    .from(appStripeConnectAccounts)
    .leftJoin(
      merchantProfiles,
      eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
    )
    .where(eq(appStripeConnectAccounts.clientId, appId));
}

/**
 * Give each account in the old columns a profile and a link. On the active
 * plane the billing row wins: it is what readers use.
 */
export async function adoptLegacyAccounts(
  tx: ConnectDb,
  app: AppBillingRow,
): Promise<void> {
  const links = await appLinks(tx, app.clientId);
  const activeAccountId = app.stripeConnectedAccountId?.trim() || "";

  for (const livemode of [true, false]) {
    const { link, profile } =
      links.find((row) => row.link.livemode === livemode) ?? {};
    const isActive = Boolean(
      activeAccountId && app.stripeLivemode === livemode,
    );
    const source = isActive ? app : link;
    const accountId = source?.stripeConnectedAccountId?.trim();
    if (!source || !accountId || profile?.stripeConnectedAccountId === accountId) {
      continue;
    }
    const adopted = await ensureMerchantProfile(tx, {
      appId: app.clientId,
      accountId,
      livemode,
      initial: {
        stripeOnboardingMethod: source.stripeOnboardingMethod,
        stripeChargesEnabled: source.stripeChargesEnabled,
        stripePayoutsEnabled: source.stripePayoutsEnabled,
        stripeDetailsSubmitted: source.stripeDetailsSubmitted,
        connectedAt: source.connectedAt,
        ...(isActive ? supplierColumns(app) : {}),
        supplierTaxId: app.supplierTaxId,
      },
    });
    await setAppProfile(tx, app.clientId, adopted);
  }
}

/** Seller details read from Stripe. */
function supplierColumns(
  row: Pick<
    MerchantProfile,
    | "supplierCountry"
    | "supplierName"
    | "supplierBusinessType"
    | "supplierAddressLine1"
    | "supplierAddressLine2"
    | "supplierAddressCity"
    | "supplierAddressState"
    | "supplierAddressPostalCode"
    | "supplierTaxIdOnFileAtStripe"
    | "supplierSyncedAt"
  > | null,
) {
  return {
    supplierCountry: row?.supplierCountry ?? null,
    supplierName: row?.supplierName ?? null,
    supplierBusinessType: row?.supplierBusinessType ?? null,
    supplierAddressLine1: row?.supplierAddressLine1 ?? null,
    supplierAddressLine2: row?.supplierAddressLine2 ?? null,
    supplierAddressCity: row?.supplierAddressCity ?? null,
    supplierAddressState: row?.supplierAddressState ?? null,
    supplierAddressPostalCode: row?.supplierAddressPostalCode ?? null,
    supplierTaxIdOnFileAtStripe: row?.supplierTaxIdOnFileAtStripe ?? false,
    supplierSyncedAt: row?.supplierSyncedAt ?? null,
  };
}

function accountColumns(profile: MerchantProfile | null) {
  return {
    stripeOnboardingMethod: profile?.stripeOnboardingMethod ?? null,
    stripeChargesEnabled: profile?.stripeChargesEnabled ?? false,
    stripePayoutsEnabled: profile?.stripePayoutsEnabled ?? false,
    stripeDetailsSubmitted: profile?.stripeDetailsSubmitted ?? false,
    connectedAt: profile?.connectedAt ?? null,
  };
}

/** Make the old columns say what the app's links and profiles say. */
export async function copyProfilesToLegacyColumns(
  tx: ConnectDb,
  appId: string,
): Promise<void> {
  const [app] = await tx
    .select({ livemode: appBillingConfig.stripeLivemode })
    .from(appBillingConfig)
    .where(eq(appBillingConfig.clientId, appId))
    .limit(1);
  const links = await appLinks(tx, appId);
  const updatedAt = new Date().toISOString();
  for (const { link, profile } of links) {
    if (profile) {
      await tx
        .update(appStripeConnectAccounts)
        .set({ ...accountColumns(profile), updatedAt })
        .where(eq(appStripeConnectAccounts.id, link.id));
    }
  }
  const active =
    links.find(({ link }) => link.livemode === app.livemode)?.profile ?? null;
  await tx
    .update(appBillingConfig)
    .set({
      stripeConnectedAccountId: active?.stripeConnectedAccountId ?? null,
      ...accountColumns(active),
      ...supplierColumns(active),
      // With no account, keep what the developer typed for the next one.
      ...(active ? { supplierTaxId: active.supplierTaxId } : {}),
      updatedAt,
    })
    .where(eq(appBillingConfig.clientId, appId));
}

/**
 * Take in a tax id older code saved on an app of this profile. Unlike the other
 * columns, Stripe cannot give it back. Call with the profile locked, before
 * changing it: until then a linked app's tax id differs from the profile's only
 * if older code wrote it.
 */
export async function adoptLegacyTaxId(
  tx: ConnectDb,
  profile: MerchantProfile,
): Promise<void> {
  const [typed] = await tx
    .select({ taxId: appBillingConfig.supplierTaxId })
    .from(appBillingConfig)
    .innerJoin(
      appStripeConnectAccounts,
      and(
        eq(appStripeConnectAccounts.clientId, appBillingConfig.clientId),
        eq(appStripeConnectAccounts.livemode, appBillingConfig.stripeLivemode),
      ),
    )
    .where(
      and(
        eq(appStripeConnectAccounts.merchantProfileId, profile.id),
        ne(appBillingConfig.supplierTaxId, profile.supplierTaxId ?? ""),
      ),
    )
    .orderBy(desc(appBillingConfig.updatedAt))
    .limit(1);
  if (typed) {
    await tx
      .update(merchantProfiles)
      .set({ supplierTaxId: typed.taxId })
      .where(eq(merchantProfiles.id, profile.id));
  }
}

/** Apps that older code stored `accountId` on, without linking its profile. */
export async function appsWithUnlinkedAccount(
  accountId: string,
): Promise<string[]> {
  const rows = await db
    .select({ appId: appBillingConfig.clientId })
    .from(appBillingConfig)
    .leftJoin(
      appStripeConnectAccounts,
      and(
        eq(appStripeConnectAccounts.clientId, appBillingConfig.clientId),
        eq(appStripeConnectAccounts.livemode, appBillingConfig.stripeLivemode),
      ),
    )
    .leftJoin(
      merchantProfiles,
      eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
    )
    .where(
      and(
        eq(appBillingConfig.stripeConnectedAccountId, accountId),
        sql`${merchantProfiles.stripeConnectedAccountId} IS DISTINCT FROM ${accountId}`,
      ),
    );
  return rows.map((row) => row.appId);
}
