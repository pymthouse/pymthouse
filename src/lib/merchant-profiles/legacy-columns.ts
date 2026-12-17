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
 * It takes in which account each app is on and what Stripe lets it do. It does
 * not take in tax ids and sellers: older code does not record which account they
 * were for, so one merchant's could end up on another's invoices.
 *
 * So for what older code does after this code has run:
 * - a tax id has to be typed again;
 * - a seller is missing or out of date until the next read from Stripe, which
 *   `account.updated` and opening the Payments page do;
 * - an app given to another owner has no account until it is handed over again
 *   with this code, or connects its own: the old one is the previous owner's.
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
  ownLinkedProfile,
  setAppProfile,
  type MerchantProfile,
} from "./profiles";

const NO_FLAGS = {
  stripeChargesEnabled: false,
  stripePayoutsEnabled: false,
  stripeDetailsSubmitted: false,
} as const;

const NO_ACCOUNT = {
  ...NO_FLAGS,
  stripeOnboardingMethod: null,
  connectedAt: null,
} as const;

const NO_SELLER = {
  supplierCountry: null,
  supplierName: null,
  supplierBusinessType: null,
  supplierAddressLine1: null,
  supplierAddressLine2: null,
  supplierAddressCity: null,
  supplierAddressState: null,
  supplierAddressPostalCode: null,
  supplierTaxId: null,
  supplierTaxIdOnFileAtStripe: false,
  supplierSyncedAt: null,
} as const;

type AccountColumns = Pick<MerchantProfile, keyof typeof NO_ACCOUNT>;

/** The columns of `row` that `shape` names. */
function pick<K extends string>(
  shape: Readonly<Record<K, unknown>>,
  row: Record<NoInfer<K>, unknown>,
) {
  const keys = Object.keys(shape) as K[];
  return Object.fromEntries(keys.map((key) => [key, row[key]]));
}

function accountColumns(row: AccountColumns) {
  return pick(NO_ACCOUNT, row) as AccountColumns;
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
 * is null where the account is not the owner's, or has no profile yet.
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
    .leftJoin(merchantProfiles, ownLinkedProfile)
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
  return {
    app,
    accountId,
    livemode,
    /** Null when the app is not linked to this account's profile. */
    profile,
    updatedAt: row.updatedAt,
    columns: {
      ...accountColumns(row),
      // OpenMeter also stamps this column. A linked profile's null means
      // Stripe has never reported that the account is ready.
      connectedAt: profile ? profile.connectedAt : row.connectedAt,
    },
  };
}

/** What one app's older columns say about the account of `profile`. */
type LegacyCopy = {
  profile: MerchantProfile;
  flags: Pick<AccountColumns, keyof typeof NO_FLAGS>;
  /** Other columns older code can have changed. */
  values: Partial<AccountColumns>;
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

/** What the copies of one profile, oldest first, change on it. */
function changesFrom(profile: MerchantProfile, copies: LegacyCopy[]) {
  // Only what each copy changed: apps on one account can have changed others.
  const changed: Partial<MerchantProfile> = {};
  for (const { values } of copies) {
    Object.assign(changed, differing(profile, values));
  }
  return differing(profile, { ...changed, ...agreedFlags(copies) });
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
  reconciled: Set<string>,
): Promise<string[]> {
  const apps = await loadOwnerApps(tx, ownerId);
  for (const app of apps) reconciled.add(app.config.id);
  const accounts = apps.flatMap((app) =>
    [legacyAccount(app, true), legacyAccount(app, false)].flatMap(
      (account) => account ?? [],
    ),
  );

  const unusable: string[] = [];
  const copies: LegacyCopy[] = [];
  for (const account of accounts) {
    const { app, profile: linked, columns, updatedAt } = account;
    if (linked) {
      copies.push({ profile: linked, flags: columns, values: columns, updatedAt });
      continue;
    }
    const owner = { ownerId, label: app.name };
    const profile = await findOrCreateProfile(tx, owner, account, columns);
    if (profile) {
      await setAppProfile(tx, app.id, profile);
      copies.push({ profile, flags: columns, values: {}, updatedAt });
    } else if (account.livemode === app.config.stripeLivemode) {
      unusable.push(app.id);
    }
  }

  await updateProfilesFrom(tx, copies);

  return unusable;
}

/**
 * Make the older columns of the owner's apps say what their profiles say. An
 * account that is not the owner's is left as it is, and readers ignore it:
 * `unusable` names the apps whose active account is one.
 */
export async function copyProfilesToLegacyColumns(
  tx: ConnectDb,
  ownerId: string,
  unusable: ReadonlySet<string>,
  reconciled: ReadonlySet<string>,
): Promise<void> {
  const updatedAt = new Date().toISOString();
  for (const app of await loadOwnerApps(tx, ownerId)) {
    // Older Connect can insert a sibling's first billing row after import.
    // Its missing profile is not a disconnect. Import it on the next change.
    if (!reconciled.has(app.config.id)) continue;
    for (const { link, profile } of app.links) {
      const columns = profile && accountColumns(profile);
      if (columns && !holds(link, columns)) {
        await tx
          .update(appStripeConnectAccounts)
          .set({ ...columns, updatedAt })
          .where(eq(appStripeConnectAccounts.id, link.id));
      }
    }
    const columns = activeColumns(app);
    if (!unusable.has(app.id) && !holds(app.config, columns)) {
      await tx
        .update(appBillingConfig)
        .set({ ...columns, updatedAt })
        .where(eq(appBillingConfig.clientId, app.id));
    }
  }
}

/** What the app's billing row should say. */
function activeColumns({ config, links }: OwnerApp) {
  const active = links.find(
    ({ link }) => link.livemode === config.stripeLivemode,
  )?.profile;
  if (active) {
    return {
      stripeConnectedAccountId: active.stripeConnectedAccountId,
      ...accountColumns(active),
      ...pick(NO_SELLER, active),
    };
  }
  // Without an account, `connectedAt` is OpenMeter's Stripe app's.
  return accountIdOf(config)
    ? { stripeConnectedAccountId: null, ...NO_ACCOUNT, ...NO_SELLER }
    : NO_SELLER;
}
