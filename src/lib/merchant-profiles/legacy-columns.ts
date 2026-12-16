/**
 * The account, flags and supplier columns on `app_billing_config` and
 * `app_stripe_connect_accounts`, from before merchant profiles.
 *
 * Readers still use them, and code older than merchant profiles still writes
 * them: production runs it while a deploy finishes or after a rollback, and
 * staging whenever an older branch is deployed. So for one release every change
 * first takes in what older code wrote, then copies the profiles back. Delete
 * this file together with the columns, once `account.ts` reads profiles.
 *
 * The copies always equal the profile, so one that differs was written by older
 * code.
 */
import { and, asc, eq } from "drizzle-orm";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";
import {
  findOrCreateProfile,
  setAppProfile,
  type MerchantProfile,
} from "./profiles";

const NO_ACCOUNT = {
  stripeOnboardingMethod: null,
  stripeChargesEnabled: false,
  stripePayoutsEnabled: false,
  stripeDetailsSubmitted: false,
  connectedAt: null,
} as const;

const NO_SUPPLIER = {
  supplierCountry: null,
  supplierName: null,
  supplierBusinessType: null,
  supplierAddressLine1: null,
  supplierAddressLine2: null,
  supplierAddressCity: null,
  supplierAddressState: null,
  supplierAddressPostalCode: null,
  supplierTaxIdOnFileAtStripe: false,
  supplierSyncedAt: null,
} as const;

type AccountColumns = Pick<MerchantProfile, keyof typeof NO_ACCOUNT>;
type SupplierColumns = Pick<MerchantProfile, keyof typeof NO_SUPPLIER>;

/** The columns of `row` that `shape` names. */
function pick<K extends string>(
  shape: Readonly<Record<K, unknown>>,
  row: Record<K, unknown>,
) {
  const keys = Object.keys(shape) as K[];
  return Object.fromEntries(keys.map((key) => [key, row[key]]));
}

function accountColumns(row: AccountColumns) {
  return pick(NO_ACCOUNT, row) as AccountColumns;
}

function supplierColumns(row: SupplierColumns) {
  return pick(NO_SUPPLIER, row) as SupplierColumns;
}

/** The entries of `values` that `row` does not already hold. */
function differing<T extends object>(row: object, values: T): Partial<T> {
  const current = row as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(values).filter(([key, value]) => current[key] !== value),
  ) as Partial<T>;
}

/** Whether `row` already holds every value in `values`. */
function holds(row: object, values: object): boolean {
  return Object.keys(differing(row, values)).length === 0;
}

function accountIdOf(
  row: { stripeConnectedAccountId: string | null } | null | undefined,
): string {
  return row?.stripeConnectedAccountId?.trim() || "";
}

/**
 * The owner's apps with their billing row, locked, and their links. `profile`
 * is null where a link has none of this owner's on its plane: older code can
 * give an app to a new owner and leave the profile behind.
 */
async function loadOwnerApps(tx: ConnectDb, ownerId: string) {
  const apps = await tx
    .select({
      id: developerApps.id,
      name: developerApps.name,
      config: appBillingConfig,
    })
    .from(developerApps)
    .innerJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .where(eq(developerApps.ownerId, ownerId))
    .orderBy(asc(developerApps.id))
    .for("update", { of: appBillingConfig });
  const links = await tx
    .select({ link: appStripeConnectAccounts, profile: merchantProfiles })
    .from(appStripeConnectAccounts)
    .innerJoin(
      developerApps,
      eq(developerApps.id, appStripeConnectAccounts.clientId),
    )
    .leftJoin(
      merchantProfiles,
      and(
        eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
        eq(merchantProfiles.ownerUserId, ownerId),
        eq(merchantProfiles.livemode, appStripeConnectAccounts.livemode),
      ),
    )
    .where(eq(developerApps.ownerId, ownerId));
  return apps.map((app) => ({
    ...app,
    links: links.filter(({ link }) => link.clientId === app.id),
  }));
}

type OwnerApp = Awaited<ReturnType<typeof loadOwnerApps>>[number];

/** What the older columns say about the app's account on one plane. */
function legacyAccount(app: OwnerApp, livemode: boolean) {
  const { config, links } = app;
  const linked = links.find(({ link }) => link.livemode === livemode);
  // On the active plane the billing row wins: it is what readers use.
  const active =
    config.stripeLivemode === livemode && Boolean(accountIdOf(config));
  const row = active ? config : linked?.link;
  const accountId = accountIdOf(row);
  if (!row || !accountId) {
    return null;
  }
  const profile =
    linked?.profile?.stripeConnectedAccountId === accountId
      ? linked.profile
      : null;
  const taxId = config.supplierTaxId?.trim() || null;
  // Older code has one tax id per app and keeps it across a plane switch, so
  // the other plane's tax id here was carried over, not typed.
  const otherPlane = links.find(({ link }) => link.livemode !== livemode);
  const carriedOver =
    profile && otherPlane?.profile?.supplierTaxId === taxId;
  return {
    app,
    accountId,
    livemode,
    /** Null when the app is not linked to this account's profile. */
    profile,
    updatedAt: row.updatedAt,
    values: {
      ...accountColumns(row),
      // Connecting OpenMeter's Stripe app writes this column too.
      connectedAt: profile?.connectedAt ?? row.connectedAt,
      ...(active
        ? {
            // Older code blanks these on a plane switch, until it has read Stripe.
            ...(config.supplierSyncedAt ? supplierColumns(config) : {}),
            ...(carriedOver ? {} : { supplierTaxId: taxId }),
          }
        : {}),
    },
  };
}

type LegacyAccount = NonNullable<ReturnType<typeof legacyAccount>>;

/**
 * Give each account older code stored a profile and a link, and bring linked
 * profiles up to date with what it wrote. Returns the apps whose active account
 * is not this owner's to use.
 */
export async function takeInLegacyWrites(
  tx: ConnectDb,
  ownerId: string,
): Promise<string[]> {
  const apps = await loadOwnerApps(tx, ownerId);
  const stored = apps.flatMap((app) =>
    [legacyAccount(app, true), legacyAccount(app, false)].flatMap(
      (account) => account ?? [],
    ),
  );

  // Only the fields each app's copy changed, as apps on one account can each
  // have changed others. Oldest first, so the latest change to a field wins.
  const changed = stored
    .flatMap(({ profile, values, updatedAt }) =>
      profile && !holds(profile, values)
        ? { profileId: profile.id, values: differing(profile, values), updatedAt }
        : [],
    )
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const { profileId, values } of changed) {
    await tx
      .update(merchantProfiles)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(eq(merchantProfiles.id, profileId));
  }

  const unusable: string[] = [];
  for (const account of stored.filter(({ profile }) => !profile)) {
    const { app } = account;
    const profile = await findOrCreateProfile(
      tx,
      { ownerId, label: app.name },
      account,
      { supplierTaxId: app.config.supplierTaxId, ...account.values },
    );
    if (profile) {
      await setAppProfile(tx, app.id, profile);
    } else if (account.livemode === app.config.stripeLivemode) {
      unusable.push(app.id);
    }
  }
  return unusable;
}

/** Make the older columns of the owner's apps say what their profiles say. */
export async function copyProfilesToLegacyColumns(
  tx: ConnectDb,
  ownerId: string,
  exceptAppIds: ReadonlySet<string>,
): Promise<void> {
  const updatedAt = new Date().toISOString();
  for (const app of await loadOwnerApps(tx, ownerId)) {
    if (exceptAppIds.has(app.id)) {
      continue;
    }
    for (const { link, profile } of app.links) {
      if (profile && !holds(link, accountColumns(profile))) {
        await tx
          .update(appStripeConnectAccounts)
          .set({ ...accountColumns(profile), updatedAt })
          .where(eq(appStripeConnectAccounts.id, link.id));
      }
    }
    const values = activeColumns(app);
    if (values && !holds(app.config, values)) {
      await tx
        .update(appBillingConfig)
        .set({ ...values, updatedAt })
        .where(eq(appBillingConfig.clientId, app.id));
    }
  }
}

/** What the app's billing row should say, or null when it has no account to show or clear. */
function activeColumns({ config, links }: OwnerApp) {
  const active = links.find(
    ({ link }) => link.livemode === config.stripeLivemode,
  )?.profile;
  if (active) {
    return {
      stripeConnectedAccountId: active.stripeConnectedAccountId,
      ...accountColumns(active),
      ...supplierColumns(active),
      supplierTaxId: active.supplierTaxId,
    };
  }
  if (!accountIdOf(config)) {
    return null;
  }
  // The tax id was that merchant's too. One typed while the app has no account
  // is kept, above, for the account it connects.
  return {
    stripeConnectedAccountId: null,
    ...NO_ACCOUNT,
    ...NO_SUPPLIER,
    supplierTaxId: null,
  };
}
