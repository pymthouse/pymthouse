import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
  users,
} from "@/db/schema";
import { reassignAppOwner } from "@/lib/admin-reassign-app-owner";
import { purgeEmptyAccountUser } from "@/lib/account-deletion";
import {
  getAppMerchantAccount,
  getMerchantConnectPlane,
  resolveMerchantConnectAccountPlane,
} from "@/lib/merchant-profiles/account";
import {
  applyConnectedAccountWebhookUpdate,
  syncConnectedAccountFlags,
} from "@/lib/merchant-profiles/account-flags";
import {
  disconnectActiveMerchantAccount,
  handAppToOwner,
  linkAppToAccount,
  loadAppForUpdate,
  MerchantConflictError,
} from "@/lib/merchant-profiles/app-link";
import {
  changeOwnerProfiles,
  getAppOwnerId,
} from "@/lib/merchant-profiles/owner-profiles";
import {
  refreshMerchantAccountLink,
  startMerchantConnect,
} from "@/lib/merchant-profiles/onboarding";
import {
  recordConnectPayment,
  resolveConnectPaymentPlane,
} from "@/lib/merchant-profiles/connect-payments";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import {
  saveAccountFlags,
  saveBillingChoice,
} from "@/lib/merchant-profiles/profile-updates";
import {
  getAppProfile,
  getProfileByAccount,
} from "@/lib/merchant-profiles/profiles";
import {
  getAppBillingConfig,
  upsertAppBillingConfig,
} from "@/lib/openmeter/billing-profiles";
import { resetHostedOpenMeterClientForTests } from "@/lib/openmeter/client";
import {
  syncSupplierFromStripe,
} from "@/lib/openmeter/supplier-sync";
import { getStripeConnectStatus } from "@/lib/openmeter/stripe-app-install";
import {
  merchantActiveConnectedAccountMatches,
  merchantSettlementDenial,
} from "@/lib/stripe/topup-ownership";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import { setAppSupplierTaxId } from "@/test-utils/supplier-tax-id";

const READY = {
  chargesEnabled: true,
  payoutsEnabled: true,
  detailsSubmitted: true,
};

const GERMAN_SELLER = {
  country: "DE",
  business_type: "company",
  company: { name: "Acme GmbH", address: { city: "Berlin" } },
};

/** Two apps of one owner, and an account id no other test uses. */
async function seedTwoApps(t: TestContext) {
  const first = await seedDeveloperAppWithClient();
  const second = await seedDeveloperAppWithClient();
  await db
    .update(developerApps)
    .set({ ownerId: first.userId })
    .where(eq(developerApps.id, second.clientId));
  t.after(async () => {
    await cleanupTestApp(second);
    await cleanupTestApp(first);
  });
  const suffix = randomUUID().slice(0, 8);
  return {
    ownerId: first.userId,
    one: first.clientId,
    two: second.clientId,
    account: (name: string) => `acct_${name}_${suffix}`,
  };
}

/** Answer every read of a connected account with `account`; count the reads. */
function mockStripe(t: TestContext, account: object) {
  for (const [name, key] of [
    ["STRIPE_SECRET_KEY", "sk_live_unit_profiles"],
    ["STRIPE_SANDBOX_SECRET_KEY", "sk_test_unit_profiles"],
  ]) {
    const previous = process.env[name];
    process.env[name] = key;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  return t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      ...account,
    }),
  );
}

function requestedUrls(network: ReturnType<typeof mockStripe>): string[] {
  return network.mock.calls.map(({ arguments: [request] }) =>
    request instanceof Request ? request.url : String(request),
  );
}

function useSelfHostedOpenMeter(t: TestContext) {
  const previous = process.env.OPENMETER_ROUTE_MODE;
  process.env.OPENMETER_ROUTE_MODE = "self_hosted";
  // The client keeps the fetch it was made with.
  resetHostedOpenMeterClientForTests();
  t.after(() => {
    resetHostedOpenMeterClientForTests();
    if (previous === undefined) delete process.env.OPENMETER_ROUTE_MODE;
    else process.env.OPENMETER_ROUTE_MODE = previous;
  });
}

/** Why a payment on `account`, for app `clientId`, would not settle; null when it would. */
function settlementDenial(input: {
  clientId: string;
  account: string;
  livemode: boolean;
  paymentId?: string;
}) {
  return merchantSettlementDenial({
    // Unrecorded, unless given: settles through the app's links.
    paymentId: `cs_unrecorded_${randomUUID()}`,
    ...input,
  });
}

async function link(appId: string, accountId: string, livemode: boolean) {
  return linkAppToAccount({
    appId,
    ownerId: await getAppOwnerId(appId),
    accountId,
    livemode,
    onboardingMethod: "account_link",
  });
}

test("account.updated reaches every app on the profile, on any plane, with one Stripe read", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const stripe = mockStripe(t, GERMAN_SELLER);
  const live = account("live");
  await link(one, live, true);
  await link(two, live, true);
  // Now parked on `two`, whose active plane is another merchant.
  await link(two, account("sandbox"), false);

  const result = await applyConnectedAccountWebhookUpdate({
    accountId: live,
    ...READY,
    expectedLivemode: true,
  });

  assert.equal(result.updated, true);
  assert.deepEqual(new Set(result.clientIds), new Set([one, two]));
  assert.equal(stripe.mock.callCount(), 1);
  const active = await getAppMerchantAccount(one);
  assert.equal(active?.chargesEnabled, true);
  assert.ok(active.connectedAt);
  assert.deepEqual(await getAppMerchantAccount(two, true), active);

  assert.equal((await getAppBillingConfig(one))?.supplierName, "Acme GmbH");
  const other = await getAppBillingConfig(two);
  assert.equal(other?.stripeConnectedAccountId, account("sandbox"));
  assert.equal(other?.stripeChargesEnabled, false);
  assert.equal(other?.supplierName, null);
});

test("copy-back leaves a sibling's first account inserted after import alone", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  await link(one, account("existing"), true);
  assert.equal(await getAppBillingConfig(two), null);
  const accountId = account("late");
  await changeOwnerProfiles([ownerId], async () => {
    // A separate connection commits the old Connect write before it parks the account.
    await upsertAppBillingConfig(two, {
      stripeLivemode: true,
      stripeConnectedAccountId: accountId,
      stripeOnboardingMethod: "account_link",
    });
  });
  assert.equal((await getAppBillingConfig(two))?.stripeConnectedAccountId, accountId);
  await saveAccountFlags(ownerId, { accountId, livemode: true }, READY);
  assert.equal((await getAppProfile(two, true))?.stripeConnectedAccountId, accountId);
  assert.equal((await getAppMerchantAccount(two))?.chargesEnabled, true);
});

test("a change retries when older Connect inserts its target after import", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  const accountId = account("concurrent");
  await assert.rejects(
    changeOwnerProfiles([ownerId], async (tx, _unusable, reconciled) => {
      await upsertAppBillingConfig(one, { stripeConnectedAccountId: accountId });
      await loadAppForUpdate(tx, one, ownerId, reconciled);
    }),
    MerchantConflictError,
  );
  assert.equal((await getAppBillingConfig(one))?.stripeConnectedAccountId, accountId);
});

test("Starter installation does not date a linked account's first Stripe readiness", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  const merchant = { accountId: account("waiting"), livemode: true };
  await link(one, merchant.accountId, true);
  const installed = "2025-01-01T00:00:00.000Z";
  await upsertAppBillingConfig(one, {
    openmeterStripeAppId: "starter",
    openmeterBillingProfileId: "profile",
    connectedAt: installed,
  });
  const restricted = { ...READY, chargesEnabled: false };
  await saveAccountFlags(ownerId, merchant, restricted);
  assert.equal((await getAppProfile(one, true))?.connectedAt, null);
  assert.equal((await getMerchantConnectPlane(one, true))?.connectedAt, null);
  assert.equal((await getAppBillingConfig(one))?.connectedAt, null);
  await saveAccountFlags(ownerId, merchant, READY);
  const firstReady = (await getAppProfile(one, true))?.connectedAt;
  assert.ok(firstReady && firstReady !== installed);
  await saveAccountFlags(ownerId, merchant, restricted);
  assert.equal((await getAppBillingConfig(one))?.connectedAt, firstReady);
});

test("an account older code stored gets its profile from the first webhook", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  const accountId = account("old");
  // What code older than merchant profiles writes.
  await upsertAppBillingConfig(one, {
    stripeLivemode: true,
    stripeConnectedAccountId: accountId,
    stripeOnboardingMethod: "account_link",
    supplierTaxId: "DE123",
  });

  const result = await applyConnectedAccountWebhookUpdate({
    accountId,
    ...READY,
    expectedLivemode: true,
  });

  assert.deepEqual(result.clientIds, [one]);
  const profile = await getProfileByAccount(accountId);
  assert.equal(profile?.ownerUserId, ownerId);
  assert.equal(profile?.stripeOnboardingMethod, "account_link");
  // Older code could have left it there from an account before this one.
  assert.equal(profile?.supplierTaxId, null);
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);

  // The profile exists now; a second app stored the same way still joins it.
  await upsertAppBillingConfig(two, {
    stripeLivemode: true,
    stripeConnectedAccountId: accountId,
  });
  const again = await applyConnectedAccountWebhookUpdate({
    accountId,
    ...READY,
    expectedLivemode: true,
  });
  assert.deepEqual(new Set(again.clientIds), new Set([one, two]));
  assert.equal((await getAppMerchantAccount(two))?.chargesEnabled, true);
});

test("an account older code connected and moved away from still gets webhooks", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await upsertAppBillingConfig(one, { stripeLivemode: false });
  await db.insert(appStripeConnectAccounts).values({
    id: randomUUID(),
    clientId: one,
    livemode: true,
    stripeConnectedAccountId: account("parked"),
  });

  const result = await applyConnectedAccountWebhookUpdate({
    accountId: account("parked"),
    ...READY,
    expectedLivemode: true,
  });

  assert.deepEqual(result.clientIds, [one]);
  assert.equal((await getAppMerchantAccount(one, true))?.chargesEnabled, true);
});

test("an account older code put in place of the linked one is kept", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, {});
  await link(one, account("before"), true);
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("after"),
  });

  await syncConnectedAccountFlags(one, account("after"), true);

  const current = await getAppMerchantAccount(one);
  assert.equal(current?.accountId, account("after"));
  assert.equal(current?.chargesEnabled, true);
  const [row] = await db
    .select({ accountId: merchantProfiles.stripeConnectedAccountId })
    .from(appStripeConnectAccounts)
    .innerJoin(
      merchantProfiles,
      eq(merchantProfiles.id, appStripeConnectAccounts.merchantProfileId),
    )
    .where(eq(appStripeConnectAccounts.clientId, one));
  assert.equal(row?.accountId, account("after"));
});

test("flags older code refreshed survive the next change, its tax id and seller do not", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await link(two, account("live"), true);
  await link(one, account("sandbox"), false);
  await link(one, account("live"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });

  // Older code may have read the seller, or been given the tax id, while the
  // app was on sandbox: it leaves them on the row when it switches.
  const flags = { stripeChargesEnabled: true, stripeDetailsSubmitted: true };
  await upsertAppBillingConfig(two, flags);
  await upsertAppBillingConfig(one, {
    ...flags,
    supplierName: "Sandbox GmbH",
    supplierSyncedAt: new Date().toISOString(),
    supplierTaxId: "DE-TEST",
  });
  await switchMerchantConnectPlane({ clientId: one, livemode: false });

  assert.equal((await getAppMerchantAccount(two))?.chargesEnabled, true);
  assert.equal((await getMerchantConnectPlane(one, true))?.stripeChargesEnabled, true);
  for (const row of [
    await getProfileByAccount(account("live")),
    await getAppBillingConfig(two),
  ]) {
    assert.equal(row?.supplierName, null);
    assert.equal(row?.supplierTaxId, "DE1");
  }
});

test("a plane switch by older code does not carry the tax id over", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(two, account("live"), true);
  await link(one, account("live"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-LIVE" });
  await link(one, account("sandbox"), false);

  for (const sandboxTaxId of [null, "DE-TEST"]) {
    await setAppSupplierTaxId({ clientId: one, taxId: sandboxTaxId });
    // What older code writes when it moves the app back to live.
    await upsertAppBillingConfig(one, {
      stripeLivemode: true,
      stripeConnectedAccountId: account("live"),
      supplierSyncedAt: null,
    });
    await syncConnectedAccountFlags(one, account("live"), true);

    for (const appId of [one, two]) {
      assert.equal((await getAppBillingConfig(appId))?.supplierTaxId, "DE-LIVE");
    }
    const sandbox = await getProfileByAccount(account("sandbox"));
    assert.equal(sandbox?.supplierTaxId, sandboxTaxId);
    await switchMerchantConnectPlane({ clientId: one, livemode: false });
  }
});

test("a merchant connected after older code disconnected one does not get its tax id", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("first"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-FIRST" });
  // What the previous release's disconnect does.
  await upsertAppBillingConfig(one, { stripeConnectedAccountId: null });
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));

  await link(one, account("second"), true);

  assert.equal((await getProfileByAccount(account("second")))?.supplierTaxId, null);
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);
  assert.equal((await getProfileByAccount(account("first")))?.supplierTaxId, "DE-FIRST");
});

test("an account older code put in another's place does not get its tax id", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("first"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-FIRST" });
  // The previous release disconnects and connects before this one sees it.
  const stripeConnectedAccountId = account("second");
  await upsertAppBillingConfig(one, { stripeConnectedAccountId });
  await db
    .update(appStripeConnectAccounts)
    .set({ stripeConnectedAccountId })
    .where(eq(appStripeConnectAccounts.clientId, one));

  await syncConnectedAccountFlags(one, account("second"), true);

  assert.equal((await getProfileByAccount(account("second")))?.supplierTaxId, null);
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);
  assert.equal((await getProfileByAccount(account("first")))?.supplierTaxId, "DE-FIRST");
});

test("apps that disagree on an account's readiness do not undo a restriction", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await link(two, account("live"), true);
  // Older code refreshes one app before Stripe restricts the account, one after.
  await upsertAppBillingConfig(one, {
    stripeChargesEnabled: true,
    stripeDetailsSubmitted: true,
  });
  await upsertAppBillingConfig(two, { stripeDetailsSubmitted: true });

  await setAppSupplierTaxId({ clientId: two, taxId: "DE1" });

  const profile = await getProfileByAccount(account("live"));
  assert.equal(profile?.stripeChargesEnabled, false);
  assert.equal(profile?.stripeDetailsSubmitted, true);
  assert.equal((await getAppMerchantAccount(one))?.chargesEnabled, false);
});

test("an account older code connected again brings what Stripe says now", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await syncConnectedAccountFlags(one, account("live"), true);
  assert.equal((await getAppMerchantAccount(one))?.chargesEnabled, true);
  // Stripe restricts the account while it is disconnected.
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("live"),
    stripeChargesEnabled: false,
  });

  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });

  const profile = await getProfileByAccount(account("live"));
  assert.equal(profile?.stripeChargesEnabled, false);
  assert.equal(profile?.stripeOnboardingMethod, "account_link");
  assert.equal((await getAppMerchantAccount(one))?.chargesEnabled, false);
});

test("an account older code put in another's place does not get its seller", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("first"), true);
  await syncConnectedAccountFlags(one, account("first"), true);
  assert.equal((await getAppBillingConfig(one))?.supplierCountry, "DE");
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("second"),
  });

  await setAppSupplierTaxId({ clientId: one, taxId: "XX1" });

  const second = await getProfileByAccount(account("second"));
  assert.equal(second?.supplierTaxId, "XX1");
  assert.equal(second?.supplierCountry, null);
  assert.equal(second?.supplierSyncedAt, null);
  assert.equal((await getAppBillingConfig(one))?.supplierCountry, null);
  assert.equal((await getProfileByAccount(account("first")))?.supplierCountry, "DE");
});

test("a tax id older code left on the row after a plane switch reaches neither plane", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-LIVE" });
  await link(one, account("sandbox"), false);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-TEST" });

  await upsertAppBillingConfig(one, {
    stripeLivemode: true,
    stripeConnectedAccountId: account("live"),
    supplierSyncedAt: null,
    // Nobody can tell if it was typed before the switch or after.
    supplierTaxId: "DE-WHOSE",
  });
  await syncConnectedAccountFlags(one, account("live"), true);

  assert.equal((await getProfileByAccount(account("live")))?.supplierTaxId, "DE-LIVE");
  assert.equal((await getProfileByAccount(account("sandbox")))?.supplierTaxId, "DE-TEST");
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE-LIVE");
});

test("a tax id older code left on the row after a disconnect does not reach the next account", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("first"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-FIRST" });
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: null,
    supplierTaxId: "DE-WHOSE",
  });

  // Any change to the owner's profiles clears it.
  await saveAccountFlags(
    ownerId,
    { accountId: account("first"), livemode: true },
    READY,
  );
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);
  await link(one, account("second"), true);

  assert.equal((await getProfileByAccount(account("second")))?.supplierTaxId, null);
  assert.equal((await getProfileByAccount(account("first")))?.supplierTaxId, "DE-FIRST");
});

test("a tax id is refused for another owner's account, not saved on the one before it", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const stranger = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(stranger));
  await link(stranger.clientId, account("theirs"), true);
  await link(one, account("own"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-OWN" });
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("theirs"),
  });

  await assert.rejects(
    setAppSupplierTaxId({ clientId: one, taxId: "XX1" }),
    /another developer account/,
  );

  assert.equal((await getProfileByAccount(account("own")))?.supplierTaxId, "DE-OWN");
  assert.equal((await getProfileByAccount(account("theirs")))?.supplierTaxId, null);
});

test("a webhook that loses its owner midway fails, so Stripe sends it again", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  const webhook = () =>
    applyConnectedAccountWebhookUpdate({
      accountId: account("live"),
      ...READY,
      expectedLivemode: true,
    });

  let outcome: Promise<unknown> = Promise.resolve();
  await db.transaction(async (tx) => {
    await tx.select().from(users).where(eq(users.id, ownerId)).for("update");
    outcome = webhook().then(
      () => "acknowledged",
      () => "failed",
    );
    // Long enough to look the owner up and wait for the lock.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tx
      .update(merchantProfiles)
      .set({ ownerUserId: nextOwner })
      .where(eq(merchantProfiles.stripeConnectedAccountId, account("live")));
    await tx
      .update(developerApps)
      .set({ ownerId: nextOwner })
      .where(eq(developerApps.id, one));
  });

  assert.equal(await outcome, "failed");
  assert.deepEqual((await webhook()).clientIds, [one]);
  assert.equal((await getAppMerchantAccount(one))?.chargesEnabled, true);
});

test("a restriction reaches an app on an account it moved away from", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const previousOwner = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(previousOwner));
  mockStripe(t, GERMAN_SELLER);
  const live = { accountId: account("live"), expectedLivemode: true };
  await link(one, live.accountId, true);
  await link(two, live.accountId, true);
  await applyConnectedAccountWebhookUpdate({ ...live, ...READY });
  await link(previousOwner.clientId, account("sandbox"), false);
  // Older code moves the app to a sandbox account left by a previous owner.
  await upsertAppBillingConfig(one, {
    stripeLivemode: false,
    stripeConnectedAccountId: account("sandbox"),
  });

  await applyConnectedAccountWebhookUpdate({
    ...live,
    ...READY,
    chargesEnabled: false,
  });

  assert.equal((await getProfileByAccount(live.accountId))?.stripeChargesEnabled, false);
  assert.equal((await getAppMerchantAccount(one, true))?.chargesEnabled, false);
  assert.equal((await getAppMerchantAccount(two))?.chargesEnabled, false);
});

test("a restriction reaches an app whose other plane belongs to a previous owner", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const previousOwner = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(previousOwner));
  mockStripe(t, GERMAN_SELLER);
  const live = { accountId: account("live"), expectedLivemode: true };
  await link(one, live.accountId, true);
  await link(two, live.accountId, true);
  await applyConnectedAccountWebhookUpdate({ ...live, ...READY });
  assert.equal((await getAppMerchantAccount(one))?.chargesEnabled, true);
  await link(previousOwner.clientId, account("sandbox"), false);
  const foreign = await getProfileByAccount(account("sandbox"));
  // Older code gave `one` to this owner and left its sandbox profile behind.
  await db.insert(appStripeConnectAccounts).values({
    id: randomUUID(),
    clientId: one,
    livemode: false,
    stripeConnectedAccountId: account("sandbox"),
    merchantProfileId: foreign?.id,
  });
  await applyConnectedAccountWebhookUpdate({
    ...live,
    ...READY,
    chargesEnabled: false,
  });

  const profile = await getProfileByAccount(live.accountId);
  assert.equal(profile?.stripeChargesEnabled, false);
  for (const appId of [one, two]) {
    assert.equal((await getAppMerchantAccount(appId))?.chargesEnabled, false);
  }
  assert.deepEqual(await getProfileByAccount(account("sandbox")), foreign);
});

test("a tax id meant for one plane never lands on the other", async (t) => {
  const { one, account } = await seedTwoApps(t);
  await link(one, account("live"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-LIVE" });
  const forSandbox = { clientId: one, taxId: "DE-TEST", livemode: false };

  await assert.rejects(setAppSupplierTaxId(forSandbox), /Connect a sandbox/);
  await link(one, account("sandbox"), false);
  await link(one, account("live"), true);
  await setAppSupplierTaxId(forSandbox);

  assert.equal((await getProfileByAccount(account("sandbox")))?.supplierTaxId, "DE-TEST");
  assert.equal((await getProfileByAccount(account("live")))?.supplierTaxId, "DE-LIVE");
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE-LIVE");
});

test("seller details older code blanked on a plane switch come back", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await syncConnectedAccountFlags(one, account("live"), true);
  await upsertAppBillingConfig(one, { supplierName: null, supplierSyncedAt: null });

  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });

  assert.equal((await getAppBillingConfig(one))?.supplierName, "Acme GmbH");
});

test("a plane switch tells OpenMeter who sells even when Stripe is down", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const network = mockStripe(t, GERMAN_SELLER);
  useSelfHostedOpenMeter(t);
  await link(one, account("live"), true);
  await syncConnectedAccountFlags(one, account("live"), true);
  await switchMerchantConnectPlane({ clientId: one, livemode: false });
  await upsertAppBillingConfig(one, {
    openmeterMerchantBillingProfileId: "prof_seller",
  });
  const requested: string[] = [];
  network.mock.mockImplementation(async (request) => {
    requested.push(request instanceof Request ? request.url : String(request));
    return Response.json({ title: "down" }, { status: 503 });
  });

  await switchMerchantConnectPlane({ clientId: one, livemode: true });

  assert.ok(requested.some((url) => url.includes("/prof_seller")));
});

test("a sandbox merchant is never written to an OpenMeter profile", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const network = mockStripe(t, GERMAN_SELLER);
  useSelfHostedOpenMeter(t);
  await upsertAppBillingConfig(one, {
    billingMode: "merchant",
    openmeterMerchantBillingProfileId: "prof_seller",
  });
  await link(one, account("sandbox"), false);
  await syncConnectedAccountFlags(one, account("sandbox"), false);
  await link(one, account("live"), true);
  network.mock.resetCalls();

  await switchMerchantConnectPlane({ clientId: one, livemode: false });
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-TEST" });

  assert.equal((await getAppBillingConfig(one))?.supplierName, "Acme GmbH");
  assert.deepEqual(
    requestedUrls(network).filter(
      (url) => new URL(url).hostname !== "api.stripe.com",
    ),
    [],
  );
});

test("a tax id is not written to an OpenMeter profile the app has not saved", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const network = mockStripe(t, GERMAN_SELLER);
  useSelfHostedOpenMeter(t);
  const previous = process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID;
  process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID = "prof_shared";
  t.after(() => {
    if (previous === undefined) {
      delete process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID;
    } else {
      process.env.OPENMETER_MERCHANT_BILLING_PROFILE_ID = previous;
    }
  });
  await upsertAppBillingConfig(one, { billingMode: "merchant" });
  await link(one, account("live"), true);

  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });

  assert.deepEqual(requestedUrls(network), []);
  const config = await getAppBillingConfig(one);
  assert.equal(config?.openmeterMerchantBillingProfileId, null);
});

test("a supplier sync reaches an app only older code put on the account", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  await upsertAppBillingConfig(two, {
    stripeLivemode: true,
    stripeConnectedAccountId: account("live"),
  });

  const status = await syncSupplierFromStripe(ownerId, {
    accountId: account("live"),
    livemode: true,
  });

  assert.equal(status, "synced");
  assert.equal((await getAppBillingConfig(two))?.supplierName, "Acme GmbH");
});

test("one app's failing OpenMeter profile does not keep the others out of date", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  const stripe = mockStripe(t, GERMAN_SELLER);
  useSelfHostedOpenMeter(t);
  for (const appId of [one, two]) {
    await upsertAppBillingConfig(appId, {
      openmeterMerchantBillingProfileId: `prof_${appId}`,
    });
    await link(appId, account("live"), true);
  }
  await syncSupplierFromStripe(ownerId, {
    accountId: account("live"),
    livemode: true,
  }).catch(() => undefined);
  // Every app's OpenMeter profile fails, so both must have been tried.
  const tried = new Set<string>();
  stripe.mock.mockImplementation(async (request) => {
    const url = request instanceof Request ? request.url : String(request);
    tried.add(url.split("/").at(-1)?.split("?")[0] ?? "");
    return Response.json({ title: "down" }, { status: 503 });
  });

  await assert.rejects(setAppSupplierTaxId({ clientId: one, taxId: "DE1" }));

  assert.deepEqual(tried, new Set([`prof_${one}`, `prof_${two}`]));

  // Whichever comes first, the other disconnects meanwhile: it has no seller now.
  tried.clear();
  stripe.mock.mockImplementation(async (request) => {
    const url = request instanceof Request ? request.url : String(request);
    tried.add(url.split("/").at(-1)?.split("?")[0] ?? "");
    await disconnectActiveMerchantAccount(tried.has(`prof_${one}`) ? two : one);
    return Response.json({ title: "down" }, { status: 503 });
  });
  await assert.rejects(setAppSupplierTaxId({ clientId: one, taxId: "DE2" }));
  assert.equal(tried.size, 1);
});

test("an app older code put on another owner's account cannot change it", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const stranger = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(stranger));
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("theirs"), true);
  await upsertAppBillingConfig(stranger.clientId, {
    stripeLivemode: true,
    stripeConnectedAccountId: account("theirs"),
    supplierTaxId: "XX1",
  });
  const before = await getProfileByAccount(account("theirs"));

  await syncConnectedAccountFlags(stranger.clientId, account("theirs"), true);
  await assert.rejects(
    setAppSupplierTaxId({ clientId: stranger.clientId, taxId: "XX2" }),
    /another developer account/,
  );

  assert.deepEqual(await getProfileByAccount(account("theirs")), before);
});

test("an app older code gave to a new owner cannot change the profile left behind", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  const before = await getProfileByAccount(account("live"));
  await db
    .update(developerApps)
    .set({ ownerId: nextOwner })
    .where(eq(developerApps.id, one));
  await upsertAppBillingConfig(one, {
    stripeChargesEnabled: true,
    supplierTaxId: "XX1",
  });

  await syncConnectedAccountFlags(one, account("live"), true);

  assert.deepEqual(await getProfileByAccount(account("live")), before);
  // The app keeps the account on its row, where this code ignores it.
  const config = await getAppBillingConfig(one);
  assert.equal(config?.stripeConnectedAccountId, account("live"));
  assert.equal(await getAppMerchantAccount(one), null);

  // It cannot take the profile to a third owner, only go back to it.
  const third = await createTestUser();
  t.after(() => deleteTestUser(third));
  assert.equal(await handAppToOwner({ id: one, ownerId: nextOwner }, third), false);
  await switchMerchantConnectPlane({ clientId: one, livemode: true });
  assert.deepEqual(await getProfileByAccount(account("live")), before);
  assert.deepEqual(
    { ...(await getAppBillingConfig(one)), updatedAt: null },
    { ...config, updatedAt: null },
  );

  // Back there, the app says what the profile says by now.
  await saveAccountFlags(
    ownerId,
    { accountId: account("live"), livemode: true },
    { ...READY, payoutsEnabled: false },
  );
  const now = await getProfileByAccount(account("live"));
  assert.equal(await handAppToOwner({ id: one, ownerId: nextOwner }, ownerId), true);
  assert.equal(await getAppOwnerId(one), ownerId);
  const back = await getAppBillingConfig(one);
  assert.equal(back?.stripeConnectedAccountId, account("live"));
  assert.equal(back?.stripePayoutsEnabled, false);
  assert.equal(back?.stripeDetailsSubmitted, true);
  assert.equal(back?.supplierTaxId, null);
  // And the next change does not bring the app's old values back.
  await saveAccountFlags(
    ownerId,
    { accountId: account("live"), livemode: true },
    { ...READY, payoutsEnabled: false },
  );
  assert.deepEqual(
    { ...(await getProfileByAccount(account("live"))), updatedAt: null },
    { ...now, updatedAt: null },
  );
});

test("an app older code gave to a new owner does not use the previous owner's account", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  const stripe = mockStripe(t, GERMAN_SELLER);
  const live = { accountId: account("live"), livemode: true };
  for (const appId of [one, two]) {
    await link(appId, live.accountId, true);
  }
  await db
    .update(developerApps)
    .set({ ownerId: nextOwner })
    .where(eq(developerApps.id, one));

  const webhook = await applyConnectedAccountWebhookUpdate({
    accountId: live.accountId,
    expectedLivemode: true,
    ...READY,
  });
  assert.deepEqual(webhook.clientIds, [two]);
  assert.equal((await getAppMerchantAccount(two))?.chargesEnabled, true);

  for (const activeLivemode of [true, false]) {
    if (!activeLivemode) {
      // What older code does when it parks the account.
      await upsertAppBillingConfig(one, {
        stripeLivemode: false,
        stripeConnectedAccountId: null,
      });
    }
    assert.equal(await getAppMerchantAccount(one, true), null);
    // The webhook can settle an earlier payment, but cannot restore a card.
    assert.deepEqual(
      await resolveMerchantConnectAccountPlane(one, live.accountId),
      { livemode: true },
    );
    assert.equal(
      await settlementDenial({ clientId: one, account: live.accountId, livemode: true }),
      null,
    );
    assert.equal(await merchantActiveConnectedAccountMatches(one, live.accountId), false);
  }
  // Older code only keeps an active account on the billing row.
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));
  await upsertAppBillingConfig(one, {
    stripeLivemode: true,
    stripeConnectedAccountId: live.accountId,
  });
  assert.deepEqual(
    await resolveMerchantConnectAccountPlane(one, live.accountId),
    { livemode: true },
  );
  await assert.rejects(
    refreshMerchantAccountLink({ id: one, ownerId: nextOwner }),
    /No Connected Account yet/,
  );
  // Nor does the Payments page show whose account it was.
  await upsertAppBillingConfig(one, { supplierName: "Acme GmbH", supplierTaxId: "DE1" });
  const status = await getStripeConnectStatus(one);
  assert.equal(status.stripeConnectedAccountId, null);
  assert.equal(status.supplierName, null);
  assert.equal(status.supplierTaxId, null);

  // Connecting makes an account of the new owner's, not a link to the old one.
  stripe.mock.mockImplementation(async (request) => {
    const url = request instanceof Request ? request.url : String(request);
    return Response.json(
      url.includes("account_links")
        ? { url: "https://connect.stripe.com/setup" }
        : { ...GERMAN_SELLER, id: account("new") },
    );
  });
  const connected = await startMerchantConnect({
    app: { id: one, ownerId: nextOwner },
    stripeLivemode: true,
  });
  assert.equal(connected.accountId, account("new"));
  assert.equal((await getAppMerchantAccount(one))?.accountId, account("new"));
  assert.equal((await getProfileByAccount(account("new")))?.ownerUserId, nextOwner);
  assert.equal(await merchantActiveConnectedAccountMatches(one, live.accountId), false);
  assert.equal(await merchantActiveConnectedAccountMatches(one, connected.accountId), true);
  assert.equal(
    await settlementDenial({ clientId: one, account: connected.accountId, livemode: true }),
    null,
  );
});

test("a payment on the previous owner's account settles after the app is reconnected in the same mode", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  const stripe = mockStripe(t, GERMAN_SELLER);
  const previous = account("live");
  await link(one, previous, true);
  // Taken while the previous owner's account was the app's live link.
  const checkout = `cs_live_${randomUUID()}`;
  const autoTopUp = `pi_${randomUUID()}`;
  for (const paymentId of [checkout, autoTopUp]) {
    await recordConnectPayment({ paymentId, appId: one, accountId: previous, livemode: true });
  }

  // Older code gives the app to a new owner, who connects in the same mode.
  await db
    .update(developerApps)
    .set({ ownerId: nextOwner })
    .where(eq(developerApps.id, one));
  stripe.mock.mockImplementation(async (request) => {
    const url = request instanceof Request ? request.url : String(request);
    return Response.json(
      url.includes("account_links")
        ? { url: "https://connect.stripe.com/setup" }
        : { ...GERMAN_SELLER, id: account("new") },
    );
  });
  const connected = await startMerchantConnect({
    app: { id: one, ownerId: nextOwner },
    stripeLivemode: true,
  });
  assert.equal((await getAppMerchantAccount(one))?.accountId, connected.accountId);
  // The app's links no longer know the previous account.
  assert.equal(await resolveMerchantConnectAccountPlane(one, previous), null);
  assert.equal(
    await settlementDenial({ clientId: one, account: previous, livemode: true }),
    "connect_account_mismatch",
  );

  // Its recorded payments still settle there, on both settlement paths.
  for (const paymentId of [checkout, autoTopUp]) {
    assert.equal(
      await settlementDenial({ clientId: one, account: previous, livemode: true, paymentId }),
      null,
    );
    assert.deepEqual(await resolveConnectPaymentPlane(one, previous, paymentId), {
      livemode: true,
    });
  }
  // A record settles only its own account, app and mode.
  assert.equal(
    await settlementDenial({ clientId: one, account: previous, livemode: false, paymentId: checkout }),
    "livemode_mismatch",
  );
  for (const [clientId, payer] of [
    [one, connected.accountId],
    [two, previous],
  ]) {
    assert.equal(
      await settlementDenial({ clientId, account: payer, livemode: true, paymentId: checkout }),
      "connect_account_mismatch",
    );
    assert.equal(await resolveConnectPaymentPlane(clientId, payer, checkout), null);
  }
  // New charges and payment-method restore still need the current owner's account.
  assert.equal(await merchantActiveConnectedAccountMatches(one, previous), false);
  assert.equal(await merchantActiveConnectedAccountMatches(one, connected.accountId), true);
});

test("a late Stripe response cannot overwrite a concurrent Connect", async (t) => {
  const { one, ownerId, account } = await seedTwoApps(t);
  const stripe = mockStripe(t, GERMAN_SELLER);
  stripe.mock.mockImplementation(async () => {
    await link(one, account("first"), false);
    return Response.json({ id: account("late") });
  });
  await assert.rejects(
    startMerchantConnect({ app: { id: one, ownerId } }),
    MerchantConflictError,
  );
  assert.equal(stripe.mock.callCount(), 1);
  assert.equal((await getAppMerchantAccount(one))?.accountId, account("first"));
  assert.equal(await getProfileByAccount(account("late")), null);
});

test("users cannot be made to pay on an account that cannot sell to them", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  await link(one, account("live"), true);
  const app = { id: one, ownerId };
  const live = { accountId: account("live"), livemode: true };
  const choose = () => saveBillingChoice(app, { billingMode: "merchant" }, live);

  await assert.rejects(choose(), MerchantConflictError);
  await saveAccountFlags(
    ownerId,
    { accountId: account("live"), livemode: true },
    READY,
  );
  await syncSupplierFromStripe(ownerId, live);
  // A German seller needs a tax id.
  await assert.rejects(choose(), MerchantConflictError);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });
  await choose();
  assert.equal((await getAppBillingConfig(one))?.billingMode, "merchant");
});

test("a different ready account cannot replace the one validated for merchant billing", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  mockStripe(t, { ...GERMAN_SELLER, country: "US" });
  const sandbox = { accountId: account("sandbox"), livemode: false };
  const live = { accountId: account("live"), livemode: true };
  const replacement = { accountId: account("replacement"), livemode: true };
  for (const merchant of [sandbox, live, replacement]) {
    await link(one, merchant.accountId, merchant.livemode);
    await syncConnectedAccountFlags(one, merchant.accountId, merchant.livemode);
  }
  for (const validated of [sandbox, live]) {
    for (const supplierTaxId of [undefined, "US-1"]) {
      await assert.rejects(
        saveBillingChoice(
          { id: one, ownerId },
          {
            billingMode: "merchant",
            softNegativeUsdMicros: "0",
            supplierTaxId,
          },
          validated,
        ),
        MerchantConflictError,
      );
      const config = await getAppBillingConfig(one);
      assert.equal(config?.billingMode, "owner_rollup");
      assert.equal(config.softNegativeUsdMicros, null);
      assert.equal(
        (await getProfileByAccount(validated.accountId))?.supplierTaxId,
        null,
      );
      assert.equal(
        (await getProfileByAccount(replacement.accountId))?.supplierTaxId,
        null,
      );
    }
  }
});

test("an account stored under the wrong Stripe mode is not used there", async (t) => {
  const { one, account } = await seedTwoApps(t);
  await link(one, account("live"), true);
  await saveAccountFlags(
    await getAppOwnerId(one),
    { accountId: account("live"), livemode: true },
    READY,
  );
  await upsertAppBillingConfig(one, { stripeLivemode: false });

  assert.equal(await getAppMerchantAccount(one), null);
  assert.equal(
    (await getAppMerchantAccount(one, true))?.accountId,
    account("live"),
  );
});

for (const { stored, linked } of [
  { stored: "linked", linked: true },
  // Older code only keeps an active account on the billing row.
  { stored: "on the billing row only", linked: false },
]) {
  test(`leaving live keeps a previous owner's account, ${stored}, for its payments`, async (t) => {
    const { one, two, account } = await seedTwoApps(t);
    const nextOwner = await createTestUser();
    t.after(() => deleteTestUser(nextOwner));
    const stripe = mockStripe(t, GERMAN_SELLER);
    const refusedOnboarding = (appId: string) => {
      stripe.mock.mockImplementation(async () =>
        Response.json({ error: { message: "refused" } }, { status: 400 }),
      );
      return assert.rejects(
        startMerchantConnect({
          app: { id: appId, ownerId: nextOwner },
          stripeLivemode: false,
        }),
      );
    };
    const newSandboxAccount = (appId: string) =>
      link(appId, account("sandbox"), false);
    for (const [appId, leave] of [
      [one, refusedOnboarding],
      [two, newSandboxAccount],
    ] as const) {
      const accountId = account(`live_${appId}`);
      await link(appId, accountId, true);
      // What older code does when it gives the app to a new owner.
      await db
        .update(developerApps)
        .set({ ownerId: nextOwner })
        .where(eq(developerApps.id, appId));
      if (!linked) {
        await db
          .delete(appStripeConnectAccounts)
          .where(eq(appStripeConnectAccounts.clientId, appId));
      }

      await leave(appId);

      const config = await getAppBillingConfig(appId);
      assert.equal(config?.stripeLivemode, false);
      assert.notEqual(config?.stripeConnectedAccountId, accountId);
      // A payment made on it before is still credited, and as live.
      assert.deepEqual(
        await resolveMerchantConnectAccountPlane(appId, accountId),
        { livemode: true },
      );
      // The new owner still cannot use it, also back on live.
      await switchMerchantConnectPlane({ clientId: appId, livemode: true });
      assert.equal(await getAppMerchantAccount(appId), null);
    }
  });
}

test("handing an app over leaves behind an account it no longer uses", async (t) => {
  const { ownerId, one, account } = await seedTwoApps(t);
  const recipient = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(recipient));
  await link(recipient.clientId, account("theirs"), true);
  await link(one, account("own"), true);
  // Older code put the recipient's account in its place, on the billing row only.
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("theirs"),
  });

  // Nor is it one of the apps a webhook for that account updates.
  const webhook = { accountId: account("own"), ...READY };
  for (const livemode of [false, true]) {
    await upsertAppBillingConfig(one, { stripeLivemode: livemode });
    const { clientIds } = await applyConnectedAccountWebhookUpdate({
      ...webhook,
      expectedLivemode: true,
    });
    assert.deepEqual(clientIds, livemode ? [] : [one]);
    await upsertAppBillingConfig(one, {
      stripeConnectedAccountId: account("theirs"),
    });
  }

  assert.equal(await handAppToOwner({ id: one, ownerId }, recipient.userId), true);

  assert.equal((await getProfileByAccount(account("own")))?.ownerUserId, ownerId);
  assert.equal((await getAppMerchantAccount(one))?.accountId, account("theirs"));
  const linked = await getAppProfile(one, true);
  assert.equal(linked?.stripeConnectedAccountId, account("theirs"));
  // Back to its first owner, so the test apps can be removed.
  await disconnectActiveMerchantAccount(one);
  assert.equal(await handAppToOwner({ id: one, ownerId: recipient.userId }, ownerId), true);
});

test("a merchant's tax id does not follow the app to another account", async (t) => {
  const { one, account } = await seedTwoApps(t);
  await link(one, account("live"), true);
  await setAppSupplierTaxId({ clientId: one, taxId: "DE1" });

  await switchMerchantConnectPlane({ clientId: one, livemode: false });
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);
  await link(one, account("sandbox"), false);
  assert.equal((await getProfileByAccount(account("sandbox")))?.supplierTaxId, null);

  // Nor to one that replaces it on the same plane.
  await setAppSupplierTaxId({ clientId: one, taxId: "DE-TEST" });
  await link(one, account("sandbox2"), false);
  assert.equal((await getProfileByAccount(account("sandbox2")))?.supplierTaxId, null);

  mockStripe(t, GERMAN_SELLER);
  await switchMerchantConnectPlane({ clientId: one, livemode: true });
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE1");
});

test("an app cannot use another owner's account, and keeps its own", async (t) => {
  const { one, account } = await seedTwoApps(t);
  const stranger = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(stranger));
  await link(one, account("theirs"), true);
  await link(stranger.clientId, account("own"), true);

  await assert.rejects(
    link(stranger.clientId, account("theirs"), true),
    /another developer account/,
  );
  await assert.rejects(link(one, account("theirs"), false), /other Stripe mode/);
  const kept = await getAppMerchantAccount(stranger.clientId);
  assert.equal(kept?.accountId, account("own"));
  assert.equal((await getAppMerchantAccount(one))?.livemode, true);
});

test("a tax id belongs to the merchant, and is refused when there is none", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const save = () => setAppSupplierTaxId({ clientId: one, taxId: " DE1 " });
  await link(one, account("sandbox"), false);
  await switchMerchantConnectPlane({ clientId: one, livemode: true });
  // Kept, it could reach another merchant: the app can move before it connects.
  await assert.rejects(save(), /Connect a live Stripe account/);
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, null);

  await link(one, account("live"), true);
  await save();
  await link(two, account("live"), true);
  assert.equal((await getAppBillingConfig(two))?.supplierTaxId, "DE1");

  await setAppSupplierTaxId({ clientId: two, taxId: "DE2" });
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE2");
});

test("account.updated reaches an account only older code stored, with spaces", async (t) => {
  const { one, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  const now = new Date().toISOString();
  await db.insert(appStripeConnectAccounts).values({
    id: randomUUID(),
    clientId: one,
    livemode: true,
    stripeConnectedAccountId: ` ${account("live")} `,
    createdAt: now,
    updatedAt: now,
  });
  await upsertAppBillingConfig(one, { stripeLivemode: false });
  assert.deepEqual(
    await resolveMerchantConnectAccountPlane(one, account("live")),
    { livemode: true },
  );

  const { clientIds } = await applyConnectedAccountWebhookUpdate({
    accountId: account("live"),
    expectedLivemode: true,
    ...READY,
  });

  assert.deepEqual(clientIds, [one]);
  assert.equal((await getAppMerchantAccount(one, true))?.chargesEnabled, true);
});

test("spaces around the account id on an app's link are removed, and its tax id saved", async (t) => {
  const { one, account } = await seedTwoApps(t);
  await link(one, account("live"), true);
  await link(one, account("sandbox"), false);
  // Older code can store it with spaces again after the migration.
  await db
    .update(appStripeConnectAccounts)
    .set({ stripeConnectedAccountId: ` ${account("live")} ` })
    .where(
      and(
        eq(appStripeConnectAccounts.clientId, one),
        eq(appStripeConnectAccounts.livemode, true),
      ),
    );

  await setAppSupplierTaxId({ clientId: one, taxId: "DE1", livemode: true });

  assert.equal((await getProfileByAccount(account("live")))?.supplierTaxId, "DE1");
  const parked = await getMerchantConnectPlane(one, true);
  assert.equal(parked?.stripeConnectedAccountId, account("live"));
});

test("a seller older code read before it changed the account does not reach the new one", async (t) => {
  const { one, account } = await seedTwoApps(t);
  await link(one, account("first"), true);
  await db
    .delete(appStripeConnectAccounts)
    .where(eq(appStripeConnectAccounts.clientId, one));
  await upsertAppBillingConfig(one, {
    stripeConnectedAccountId: account("second"),
    supplierName: "First GmbH",
    supplierSyncedAt: new Date().toISOString(),
  });

  await saveAccountFlags(
    await getAppOwnerId(one),
    { accountId: account("second"), livemode: true },
    READY,
  );

  assert.equal((await getProfileByAccount(account("second")))?.supplierName, null);
  assert.equal((await getAppBillingConfig(one))?.supplierName, null);
  assert.equal((await getAppBillingConfig(one))?.stripeChargesEnabled, true);
});

test("switching planes brings back that merchant's details; disconnecting drops only the link", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  const stripe = mockStripe(t, GERMAN_SELLER);
  for (const appId of [one, two]) {
    await link(appId, account("live"), true);
  }
  await syncConnectedAccountFlags(one, account("live"), true);
  await switchMerchantConnectPlane({ clientId: one, livemode: false });
  assert.equal((await getAppBillingConfig(one))?.supplierName, null);

  // Stripe cannot be reached: the stored details are still right.
  stripe.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  const back = await switchMerchantConnectPlane({ clientId: one, livemode: true });
  assert.equal(back.ready, true);
  assert.equal((await getAppBillingConfig(one))?.supplierName, "Acme GmbH");

  await disconnectActiveMerchantAccount(one);
  assert.equal(await getAppMerchantAccount(one), null);
  assert.equal((await getAppBillingConfig(one))?.supplierName, null);
  assert.equal((await getAppMerchantAccount(two))?.accountId, account("live"));
  assert.ok(await getProfileByAccount(account("live")));
});

test("a profile follows its app to a new owner, unless another app uses it", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  await link(one, account("live"), true);
  await link(two, account("live"), true);

  const shared = await reassignAppOwner({ appId: one, newOwnerUserId: nextOwner });
  assert.equal(shared.ok, false);
  assert.equal((await getProfileByAccount(account("live")))?.ownerUserId, ownerId);

  // An app only older code put on the account counts as well.
  await disconnectActiveMerchantAccount(two);
  await upsertAppBillingConfig(two, {
    stripeConnectedAccountId: account("live"),
  });
  const unlinked = await reassignAppOwner({ appId: one, newOwnerUserId: nextOwner });
  assert.equal(unlinked.ok, false);

  await disconnectActiveMerchantAccount(two);
  const alone = await reassignAppOwner({ appId: one, newOwnerUserId: nextOwner });
  assert.equal(alone.ok, true);
  assert.equal(
    (await getProfileByAccount(account("live")))?.ownerUserId,
    nextOwner,
  );
});

test("a link and a transfer at the same time never leave an app on another owner's profile", async (t) => {
  const { ownerId, one, two, account } = await seedTwoApps(t);
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));

  for (let round = 0; round < 10; round += 1) {
    const accountId = account(`round${round}`);
    await link(one, accountId, true);
    const [linked, moved] = await Promise.allSettled([
      link(two, accountId, true),
      handAppToOwner({ id: one, ownerId }, nextOwner),
    ]);

    const transferred = moved.status === "fulfilled" && moved.value;
    assert.equal(linked.status, transferred ? "rejected" : "fulfilled");
    const owner = transferred ? nextOwner : ownerId;
    assert.equal((await getProfileByAccount(accountId))?.ownerUserId, owner);

    await disconnectActiveMerchantAccount(two);
    if (transferred) {
      await handAppToOwner({ id: one, ownerId: nextOwner }, ownerId);
    }
  }
});

const ACCOUNT_REMOVALS: Array<[string, (userId: string) => Promise<unknown>]> = [
  ["closing an account", purgeEmptyAccountUser],
  // As account deletion did before it knew about profiles.
  [
    "deleting the user row",
    (userId) => db.delete(users).where(eq(users.id, userId)),
  ],
];

for (const [name, remove] of ACCOUNT_REMOVALS) {
  test(`${name} removes the profiles no app uses`, async () => {
    const userId = await createTestUser();
    const accountId = `acct_closed_${randomUUID().slice(0, 8)}`;
    await db.insert(merchantProfiles).values({
      id: randomUUID(),
      ownerUserId: userId,
      livemode: true,
      label: "Unused",
      stripeConnectedAccountId: accountId,
    });
    await remove(userId);
    assert.equal(await getProfileByAccount(accountId), null);
  });
}

test("webhooks and plane switches on shared profiles do not block each other", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  mockStripe(t, {});
  for (const appId of [one, two]) {
    await link(appId, account("live"), true);
    await link(appId, account("sandbox"), false);
  }
  const webhook = (name: string, livemode: boolean) =>
    applyConnectedAccountWebhookUpdate({
      accountId: account(name),
      ...READY,
      expectedLivemode: livemode,
    });
  await Promise.all(
    [0, 1, 2, 3].flatMap((round) => [
      webhook("live", true),
      webhook("sandbox", false),
      switchMerchantConnectPlane({ clientId: one, livemode: round % 2 === 0 }),
      switchMerchantConnectPlane({ clientId: two, livemode: round % 2 === 1 }),
    ]),
  );
  for (const appId of [one, two]) {
    const config = await getAppBillingConfig(appId);
    assert.equal(
      config?.stripeConnectedAccountId,
      account(config?.stripeLivemode ? "live" : "sandbox"),
    );
    assert.equal(config?.stripeChargesEnabled, true);
  }
});
