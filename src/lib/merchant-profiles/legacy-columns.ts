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
 * Known limits. Older code does not record which account a value was for, so
 * these sequences, run on older code after this code has run, are misread:
 * - a tax id changed on one plane, then a switch: it goes to the plane now active;
 * - a seller read from Stripe, then another account put in its place, before that
 *   one is read: the new account gets the old seller until the next read;
 * - the same account disconnected and connected again, then a new tax id: the
 *   profile keeps the one it had;
 * - an app given to another owner: it misses webhooks for its account until it
 *   is handed over again with this code;
 * - apps on one account that read different sellers: the one whose row changed
 *   last wins, field by field.
 * So after a rollback, do not change tax ids, Stripe accounts or app owners
 * until this code runs again.
 */
import { and, asc, eq, sql } from "drizzle-orm";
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
 * is null where the linked one is not this owner's, or not for the stored
 * account: older code can give an app to a new owner, or store another account,
 * and leave the link to the profile as it was. `copiedFrom` is the profile the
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
    .leftJoin(
      merchantProfiles,
      and(
        eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
        eq(merchantProfiles.ownerUserId, ownerId),
        eq(merchantProfiles.livemode, appStripeConnectAccounts.livemode),
        eq(
          merchantProfiles.stripeConnectedAccountId,
          sql`btrim(${appStripeConnectAccounts.stripeConnectedAccountId})`,
        ),
      ),
    )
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

/**
 * The seller, if older code read it from Stripe since the billing row was
 * copied. It blanks the date on a plane switch, but keeps it on a disconnect.
 */
function syncedSupplier({ config, copiedFrom }: OwnerApp) {
  const isNew =
    config.supplierSyncedAt &&
    config.supplierSyncedAt !== copiedFrom?.supplierSyncedAt;
  return isNew ? supplierColumns(config) : {};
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
  /** What older code last read from Stripe. */
  const fromStripe = {
    stripeChargesEnabled: row.stripeChargesEnabled,
    stripePayoutsEnabled: row.stripePayoutsEnabled,
    stripeDetailsSubmitted: row.stripeDetailsSubmitted,
    ...(active ? syncedSupplier(app) : {}),
  };
  return {
    app,
    accountId,
    livemode,
    fromStripe,
    /** Null when the app is not linked to this account's profile. */
    profile,
    updatedAt: row.updatedAt,
    values: {
      ...accountColumns(row),
      // Connecting OpenMeter's Stripe app writes this column too.
      connectedAt: profile?.connectedAt ?? row.connectedAt,
      ...fromStripe,
      // One typed while the app has no account is for the next one it gets.
      ...(active || (!profile && !accountIdOf(config)) ? typedTaxId(app) : {}),
    },
  };
}

type LegacyAccount = NonNullable<ReturnType<typeof legacyAccount>>;

/**
 * Older code refreshes one app at a time, so apps on one account can disagree on
 * whether Stripe lets it charge. Only yes when they all say so: the next refresh
 * corrects a wrong no, while a wrong yes takes payments on a restricted account.
 */
function agreedFlags(copies: { values: LegacyAccount["fromStripe"] }[]) {
  return {
    stripeChargesEnabled: copies.every((c) => c.values.stripeChargesEnabled),
    stripePayoutsEnabled: copies.every((c) => c.values.stripePayoutsEnabled),
    stripeDetailsSubmitted: copies.every((c) => c.values.stripeDetailsSubmitted),
  };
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
  const copies: {
    profile: MerchantProfile;
    values: LegacyAccount["fromStripe"];
    updatedAt: string;
  }[] = [];
  for (const account of accounts) {
    const { app, profile: linked, updatedAt } = account;
    if (linked) {
      copies.push({ profile: linked, values: account.values, updatedAt });
      continue;
    }
    const profile = await findOrCreateProfile(
      tx,
      { ownerId, label: app.name },
      account,
      account.values,
    );
    if (profile) {
      await setAppProfile(tx, app.id, profile);
      copies.push({ profile, values: account.fromStripe, updatedAt });
    } else if (account.livemode === app.config.stripeLivemode) {
      unusable.push(app.id);
    }
  }

  // Only the fields each app's copy changed, as apps on one account can each
  // have changed others. Oldest first, so the latest change to a field wins.
  copies.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const { profile, values } of copies) {
    const flags = agreedFlags(copies.filter((c) => c.profile.id === profile.id));
    const changed = differing(profile, { ...values, ...flags });
    if (Object.keys(changed).length > 0) {
      await tx
        .update(merchantProfiles)
        .set({ ...changed, updatedAt: new Date().toISOString() })
        .where(eq(merchantProfiles.id, profile.id));
    }
  }

  for (const app of apps) {
    if (app.copiedFrom && !accountIdOf(app.config)) {
      // Older code disconnected that merchant, or moved to a plane without one.
      await tx
        .update(appBillingConfig)
        .set({ ...NO_MERCHANT, ...typedTaxId(app) })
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
  // A tax id typed while the app has no account is for the one it connects.
  return accountIdOf(config) ? NO_MERCHANT : null;
}
