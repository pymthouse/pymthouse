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
 * code. Older code has one tax id per app and leaves it there when it switches
 * plane or disconnects; `copiedFromProfileId` says whose it was.
 *
 * Older code does not record which account a tax id or a seller was for. Both are
 * taken in only for the merchant the row was copied from, so one merchant's never
 * end up on another's invoices.
 *
 * Known limits, for what older code does after this code has run:
 * - a tax id typed for an account connected since, or switched to, is dropped.
 *   That account's seller is too, until the next read from Stripe;
 * - of two apps on one account given different tax ids, the one whose row
 *   changed last wins;
 * - an app given to another owner misses webhooks for its account until it is
 *   handed over again with this code.
 * So after a rollback, do not change tax ids, Stripe accounts or app owners
 * until this code runs again.
 */
import { asc, eq } from "drizzle-orm";
import {
  appBillingConfig,
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import type { ConnectDb } from "./account";
import {
  findOrCreateProfile,
  linkedProfileOf,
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

/** A billing row with no merchant, and no tax id, which was the merchant's. */
const NO_MERCHANT = {
  stripeConnectedAccountId: null,
  ...NO_ACCOUNT,
  ...NO_SUPPLIER,
  supplierTaxId: null,
  copiedFromProfileId: null,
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
 * is null where `linkedProfileOf` finds none. `copiedFrom` is the profile the
 * billing row was last copied from, as it still was then.
 */
async function loadOwnerApps(tx: ConnectDb, ownerId: string) {
  const apps = await tx
    .select({
      id: developerApps.id,
      name: developerApps.name,
      config: appBillingConfig,
      copiedFrom: merchantProfiles,
    })
    .from(developerApps)
    .innerJoin(appBillingConfig, eq(appBillingConfig.clientId, developerApps.id))
    .leftJoin(
      merchantProfiles,
      eq(merchantProfiles.id, appBillingConfig.copiedFromProfileId),
    )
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
    .leftJoin(merchantProfiles, linkedProfileOf(ownerId))
    .where(eq(developerApps.ownerId, ownerId));
  return apps.map((app) => ({
    ...app,
    links: links.filter(({ link }) => link.clientId === app.id),
  }));
}

type OwnerApp = Awaited<ReturnType<typeof loadOwnerApps>>[number];

/** The tax id, if older code changed it since the billing row was copied. */
function typedTaxId({ config, copiedFrom }: OwnerApp) {
  const supplierTaxId = config.supplierTaxId?.trim() || null;
  return supplierTaxId === (copiedFrom?.supplierTaxId ?? null)
    ? {}
    : { supplierTaxId };
}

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
  // Older code leaves the last merchant's tax id and seller on the row.
  const ownDetails =
    active &&
    (!app.copiedFrom ||
      app.copiedFrom.stripeConnectedAccountId === accountId);
  return {
    app,
    accountId,
    livemode,
    /** Null when the app is not linked to this account's profile. */
    profile,
    updatedAt: row.updatedAt,
    account: {
      ...accountColumns(row),
      // Connecting OpenMeter's Stripe app writes this column too.
      connectedAt: profile?.connectedAt ?? row.connectedAt,
    },
    taxId: ownDetails ? typedTaxId(app) : {},
    /** The seller older code last read from Stripe. */
    seller:
      ownDetails && config.supplierSyncedAt ? supplierColumns(config) : null,
  };
}

/** What one app's older columns say about the account of `profile`. */
type LegacyCopy = {
  profile: MerchantProfile;
  flags: Pick<
    AccountColumns,
    "stripeChargesEnabled" | "stripePayoutsEnabled" | "stripeDetailsSubmitted"
  >;
  /** The other columns older code can have changed. */
  values: Partial<AccountColumns> & { supplierTaxId?: string | null };
  seller: SupplierColumns | null;
  updatedAt: string;
};

/**
 * Older code refreshes one app at a time, so apps on one account can disagree on
 * whether Stripe lets it charge. Only yes when they all say so: the next refresh
 * corrects a wrong no, while a wrong yes takes payments on a restricted account.
 */
function agreedFlags(copies: LegacyCopy[]): LegacyCopy["flags"] {
  return {
    stripeChargesEnabled: copies.every((c) => c.flags.stripeChargesEnabled),
    stripePayoutsEnabled: copies.every((c) => c.flags.stripePayoutsEnabled),
    stripeDetailsSubmitted: copies.every((c) => c.flags.stripeDetailsSubmitted),
  };
}

/** The last seller read from Stripe, whole, if it is newer than the profile's. */
function newestSeller(profile: MerchantProfile, copies: LegacyCopy[]) {
  let newest: SupplierColumns = profile;
  for (const { seller } of copies) {
    if (
      seller?.supplierSyncedAt &&
      seller.supplierSyncedAt > (newest.supplierSyncedAt ?? "")
    ) {
      newest = seller;
    }
  }
  return supplierColumns(newest);
}

/** What the copies of one profile, oldest first, change on it. */
function changesFrom(profile: MerchantProfile, copies: LegacyCopy[]) {
  // Only what each copy changed: apps on one account can have changed others.
  const changed: Partial<MerchantProfile> = {};
  for (const { values } of copies) {
    Object.assign(changed, differing(profile, values));
  }
  return differing(profile, {
    ...changed,
    ...newestSeller(profile, copies),
    ...agreedFlags(copies),
  });
}

/** Bring the profiles up to date with what older code wrote on their copies. */
async function updateProfilesFrom(
  tx: ConnectDb,
  copies: LegacyCopy[],
): Promise<void> {
  copies.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const profiles = new Map(copies.map(({ profile }) => [profile.id, profile]));
  for (const profile of profiles.values()) {
    const changed = changesFrom(
      profile,
      copies.filter((copy) => copy.profile.id === profile.id),
    );
    if (Object.keys(changed).length > 0) {
      await tx
        .update(merchantProfiles)
        .set({ ...changed, updatedAt: new Date().toISOString() })
        .where(eq(merchantProfiles.id, profile.id));
    }
  }
}

/**
 * Give each account older code stored a profile and a link, and bring the
 * profiles up to date with what it wrote. Returns the apps whose active account
 * is not this owner's to use.
 */
export async function takeInLegacyWrites(
  tx: ConnectDb,
  ownerId: string,
): Promise<string[]> {
  const apps = await loadOwnerApps(tx, ownerId);
  const accounts = apps.flatMap((app) =>
    [legacyAccount(app, true), legacyAccount(app, false)].flatMap(
      (account) => account ?? [],
    ),
  );

  const unusable: string[] = [];
  const copies: LegacyCopy[] = [];
  for (const { app, profile: linked, taxId, ...account } of accounts) {
    const copy = {
      flags: account.account,
      seller: account.seller,
      updatedAt: account.updatedAt,
    };
    if (linked) {
      const values = { ...account.account, ...taxId };
      copies.push({ ...copy, profile: linked, values });
      continue;
    }
    const profile = await findOrCreateProfile(
      tx,
      { ownerId, label: app.name },
      account,
      { ...account.account, ...account.seller, ...taxId },
    );
    if (profile) {
      await setAppProfile(tx, app.id, profile);
      // The same account connected again: the tax id was changed since.
      const values = app.copiedFrom?.id === profile.id ? taxId : {};
      copies.push({ ...copy, profile, values });
    } else if (account.livemode === app.config.stripeLivemode) {
      unusable.push(app.id);
    }
  }

  await updateProfilesFrom(tx, copies);

  for (const app of apps) {
    if (app.copiedFrom && !accountIdOf(app.config)) {
      // Older code disconnected that merchant, or moved to a plane without one.
      await tx
        .update(appBillingConfig)
        .set(NO_MERCHANT)
        .where(eq(appBillingConfig.clientId, app.id));
    }
  }
  return unusable;
}

/**
 * Make the older columns of the owner's apps say what their profiles say.
 * Leaves the billing rows of `exceptAppIds` alone.
 */
export async function copyProfilesToLegacyColumns(
  tx: ConnectDb,
  ownerId: string,
  exceptAppIds: ReadonlySet<string>,
): Promise<void> {
  const updatedAt = new Date().toISOString();
  for (const app of await loadOwnerApps(tx, ownerId)) {
    for (const { link, profile } of app.links) {
      if (profile && !holds(link, accountColumns(profile))) {
        await tx
          .update(appStripeConnectAccounts)
          .set({ ...accountColumns(profile), updatedAt })
          .where(eq(appStripeConnectAccounts.id, link.id));
      }
    }
    const values = exceptAppIds.has(app.id) ? null : activeColumns(app);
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
      copiedFromProfileId: active.id,
    };
  }
  // Older code lets a tax id be typed before the app's first account.
  return accountIdOf(config) ? NO_MERCHANT : null;
}
