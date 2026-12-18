/**
 * App users' Stripe customers on a connected account (`app_user_stripe_customers`).
 */
import { and, eq, isNull, or } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/db/index";
import {
  appBillingConfig,
  appUserStripeCustomers,
  merchantProfiles,
} from "@/db/schema";
import {
  appUserRetailCustomerKey,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import { createConnectedCustomer } from "@/lib/stripe/connect-accounts";
import { getAppMerchantAccountWithPlane } from "./account";

/**
 * OpenMeter customer stamped on `app_user_stripe_customers`.
 *
 * Callers (payment-method checkout, cutover scripts) still pass the legacy
 * compound `app_…:externalUserId` key. Persist the retail customer instead —
 * `eu_{end_users.id}` for end-users even under owner_rollup /
 * connectPaymentsOnly — so Stripe customers point at the card holder, not
 * the owner wallet.
 *
 * Trust a caller/stored OpenMeter id only when its key already matches that
 * canonical retail customer; otherwise drop the id rather than keep a
 * legacy or owner-wallet customer.
 */
async function resolveCanonicalOpenMeterCustomerLink(input: {
  clientId: string;
  externalUserId: string;
  openmeterCustomerId?: string | null;
  openmeterCustomerKey?: string | null;
  storedCustomerId?: string | null;
  storedCustomerKey?: string | null;
}): Promise<{
  openmeterCustomerKey: string;
  openmeterCustomerId: string | null;
}> {
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
  });
  const openmeterCustomerKey = appUserRetailCustomerKey(identity);
  const callerKey = input.openmeterCustomerKey?.trim() || "";
  const callerId = input.openmeterCustomerId?.trim() || "";
  if (callerKey === openmeterCustomerKey && callerId) {
    return {
      openmeterCustomerKey,
      openmeterCustomerId: callerId,
    };
  }
  const storedKey = input.storedCustomerKey?.trim() || "";
  const storedId = input.storedCustomerId?.trim() || "";
  if (storedKey === openmeterCustomerKey && storedId) {
    return {
      openmeterCustomerKey,
      openmeterCustomerId: storedId,
    };
  }
  return {
    openmeterCustomerKey,
    openmeterCustomerId: null,
  };
}

export async function upsertAppUserStripeCustomer(input: {
  clientId: string;
  externalUserId: string;
  stripeConnectedAccountId: string;
  stripeCustomerId: string;
  openmeterCustomerId?: string | null;
  openmeterCustomerKey?: string | null;
}): Promise<void> {
  const existing = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, input.clientId),
        eq(appUserStripeCustomers.externalUserId, input.externalUserId),
        eq(
          appUserStripeCustomers.stripeConnectedAccountId,
          input.stripeConnectedAccountId,
        ),
      ),
    )
    .limit(1);
  const canonical = await resolveCanonicalOpenMeterCustomerLink({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
    openmeterCustomerId: input.openmeterCustomerId,
    openmeterCustomerKey: input.openmeterCustomerKey,
    storedCustomerId: existing[0]?.openmeterCustomerId,
    storedCustomerKey: existing[0]?.openmeterCustomerKey,
  });
  const now = new Date().toISOString();
  if (existing[0]) {
    await db
      .update(appUserStripeCustomers)
      .set({
        stripeCustomerId: input.stripeCustomerId,
        openmeterCustomerId: canonical.openmeterCustomerId,
        openmeterCustomerKey: canonical.openmeterCustomerKey,
        updatedAt: now,
      })
      .where(eq(appUserStripeCustomers.id, existing[0].id));
    return;
  }
  await db.insert(appUserStripeCustomers).values({
    id: uuidv4(),
    clientId: input.clientId,
    externalUserId: input.externalUserId,
    stripeConnectedAccountId: input.stripeConnectedAccountId,
    stripeCustomerId: input.stripeCustomerId,
    openmeterCustomerId: canonical.openmeterCustomerId,
    openmeterCustomerKey: canonical.openmeterCustomerKey,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * An app user holds one Stripe customer per connected account, so the account
 * is part of the lookup — without it a live-plane read can return the sandbox
 * `cus_` (or the reverse).
 */
export async function getAppUserStripeCustomer(input: {
  clientId: string;
  externalUserId: string;
  stripeConnectedAccountId: string;
}): Promise<typeof appUserStripeCustomers.$inferSelect | null> {
  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, input.clientId),
        eq(appUserStripeCustomers.externalUserId, input.externalUserId),
        eq(
          appUserStripeCustomers.stripeConnectedAccountId,
          input.stripeConnectedAccountId,
        ),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/** An app user's Stripe customer on an account the app collects or collected on. */
export type AppUserStripeAccount = {
  accountId: string;
  livemode: boolean;
  stripeCustomerId: string;
  /** Whether the app collects on this account now. */
  current: boolean;
};

/** Bounded retries when a plane switch lands between the two reads below. */
const MAX_PLANE_CONSISTENCY_ATTEMPTS = 3;

/**
 * Test-only: runs once between the customer-row read and the plane comparison,
 * to land a plane switch in that window. Always `null` (inert) outside test.
 */
let afterCustomerRowReadForTests: (() => Promise<void>) | null = null;

export function __setAfterCustomerRowReadForTests(
  fn: (() => Promise<void>) | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__setAfterCustomerRowReadForTests is only available in test",
    );
  }
  afterCustomerRowReadForTests = fn;
}

/**
 * Test-only: runs once after the eligibility lookup has read the plane and
 * before the plane comparison, to land a revert in that window. Always `null`
 * (inert) outside test.
 */
let afterEligibilityReadForTests: (() => Promise<void>) | null = null;

export function __setAfterEligibilityReadForTests(
  fn: (() => Promise<void>) | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__setAfterEligibilityReadForTests is only available in test",
    );
  }
  afterEligibilityReadForTests = fn;
}

/**
 * Every account of the app's active plane the user has been a customer on, also
 * ones the app has since disconnected or replaced. An account dropped before
 * merchant profiles has none to say which plane it is on, so it is included,
 * and Stripe refuses the read if it is on the other one.
 *
 * The plane is read twice — once with the customer rows, once for the current
 * account. A plane switch landing between the two reads would mark every row
 * former and miss the new plane's rows entirely, so a mismatch is retried
 * against the new plane. Still moving after the last attempt is an error, not
 * a half-read: a wrong answer here silently drops money from billing history.
 */
export async function listAppUserStripeAccounts(input: {
  clientId: string;
  externalUserId: string;
}): Promise<AppUserStripeAccount[]> {
  for (let attempt = 1; ; attempt++) {
    const { accounts, planeChanged } = await readAppUserStripeAccounts(input);
    if (!planeChanged) {
      return accounts;
    }
    if (attempt >= MAX_PLANE_CONSISTENCY_ATTEMPTS) {
      throw new Error(
        "The app's Stripe plane keeps changing while listing its users' accounts; try again",
      );
    }
  }
}

async function readAppUserStripeAccounts(input: {
  clientId: string;
  externalUserId: string;
}): Promise<{ accounts: AppUserStripeAccount[]; planeChanged: boolean }> {
  const rows = await db
    .select({
      accountId: appUserStripeCustomers.stripeConnectedAccountId,
      stripeCustomerId: appUserStripeCustomers.stripeCustomerId,
      livemode: appBillingConfig.stripeLivemode,
    })
    .from(appUserStripeCustomers)
    .innerJoin(
      appBillingConfig,
      eq(appBillingConfig.clientId, appUserStripeCustomers.clientId),
    )
    .leftJoin(
      merchantProfiles,
      eq(
        merchantProfiles.stripeConnectedAccountId,
        appUserStripeCustomers.stripeConnectedAccountId,
      ),
    )
    .where(
      and(
        eq(appUserStripeCustomers.clientId, input.clientId),
        eq(appUserStripeCustomers.externalUserId, input.externalUserId),
        or(
          isNull(merchantProfiles.livemode),
          eq(merchantProfiles.livemode, appBillingConfig.stripeLivemode),
        ),
      ),
    );
  if (afterCustomerRowReadForTests) {
    await afterCustomerRowReadForTests();
  }
  // Read the plane and the eligible account together: the plane is what the
  // customer rows must be compared against, and reading it separately can miss
  // a switch that reverts before the comparison (rows read on live, switch to
  // an unused sandbox, back to live — a second read would see live again and
  // mark every live row former).
  const planeAndAccount = await getAppMerchantAccountWithPlane(input.clientId);
  if (afterEligibilityReadForTests) {
    await afterEligibilityReadForTests();
  }
  const [rowPlane] = rows;
  // Compare the raw configured plane, independent of account eligibility: a
  // switch to a plane with no eligible account (never set up, or the account
  // belongs to another owner) must still be detected — null from the
  // eligibility read means "no account", not "the plane did not move". Only
  // rows the switch left behind trigger the retry: when the active plane has
  // no customer rows at all, the read is complete, not half-read.
  const planeChanged =
    rowPlane !== undefined &&
    (planeAndAccount === null ||
      planeAndAccount.livemode !== rowPlane.livemode);
  return {
    accounts: rows.map((row) => ({
      accountId: row.accountId,
      stripeCustomerId: row.stripeCustomerId,
      livemode: row.livemode,
      current: planeAndAccount?.account?.accountId === row.accountId,
    })),
    planeChanged,
  };
}

/** Reverse map: Connect `cus_…` → app user (for payment_method.attached restore). */
export async function findAppUserStripeCustomerByStripeId(
  stripeCustomerId: string,
): Promise<typeof appUserStripeCustomers.$inferSelect | null> {
  const trimmed = stripeCustomerId.trim();
  if (!trimmed.startsWith("cus_")) {
    return null;
  }
  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(eq(appUserStripeCustomers.stripeCustomerId, trimmed))
    .limit(1);
  return rows[0] ?? null;
}

export async function ensureMerchantOwnedStripeCustomer(input: {
  clientId: string;
  externalUserId: string;
  accountId: string;
  name?: string;
  openmeterCustomerId?: string;
  openmeterCustomerKey?: string;
  livemode?: boolean;
}): Promise<string> {
  const existing = await getAppUserStripeCustomer({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
    stripeConnectedAccountId: input.accountId,
  });
  const canonical = await resolveCanonicalOpenMeterCustomerLink({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
    openmeterCustomerId: input.openmeterCustomerId,
    openmeterCustomerKey: input.openmeterCustomerKey,
    storedCustomerId: existing?.openmeterCustomerId,
    storedCustomerKey: existing?.openmeterCustomerKey,
  });
  if (existing?.stripeCustomerId) {
    const keyStale =
      existing.openmeterCustomerKey !== canonical.openmeterCustomerKey;
    const idStale =
      (existing.openmeterCustomerId ?? null) !== canonical.openmeterCustomerId;
    if (keyStale || idStale) {
      await upsertAppUserStripeCustomer({
        clientId: input.clientId,
        externalUserId: input.externalUserId,
        stripeConnectedAccountId: input.accountId,
        stripeCustomerId: existing.stripeCustomerId,
        openmeterCustomerId: canonical.openmeterCustomerId,
        openmeterCustomerKey: canonical.openmeterCustomerKey,
      });
    }
    return existing.stripeCustomerId;
  }
  const stripeCustomerId = await createConnectedCustomer({
    accountId: input.accountId,
    name: input.name ?? input.externalUserId,
    livemode: input.livemode !== false,
    metadata: {
      pymthouse_client_id: input.clientId,
      external_user_id: input.externalUserId,
      ...(canonical.openmeterCustomerId
        ? { openmeter_customer_id: canonical.openmeterCustomerId }
        : {}),
      customer_key: canonical.openmeterCustomerKey,
    },
  });
  await upsertAppUserStripeCustomer({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
    stripeConnectedAccountId: input.accountId,
    stripeCustomerId,
    openmeterCustomerId: canonical.openmeterCustomerId,
    openmeterCustomerKey: canonical.openmeterCustomerKey,
  });
  return stripeCustomerId;
}
