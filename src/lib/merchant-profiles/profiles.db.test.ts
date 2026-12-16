import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import {
  appStripeConnectAccounts,
  developerApps,
  merchantProfiles,
} from "@/db/schema";
import { reassignAppOwner } from "@/lib/admin-reassign-app-owner";
import { purgeEmptyAccountUser } from "@/lib/account-deletion";
import { getAppMerchantAccount } from "@/lib/merchant-profiles/account";
import {
  applyConnectedAccountWebhookUpdate,
  syncConnectedAccountFlags,
} from "@/lib/merchant-profiles/account-flags";
import {
  disconnectActiveMerchantAccount,
  linkAppToAccount,
} from "@/lib/merchant-profiles/app-link";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import { getProfileByAccount } from "@/lib/merchant-profiles/profiles";
import {
  getAppBillingConfig,
  upsertAppBillingConfig,
} from "@/lib/openmeter/billing-profiles";
import { setAppSupplierTaxId } from "@/lib/openmeter/supplier-sync";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";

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

function link(appId: string, accountId: string, livemode: boolean) {
  return linkAppToAccount({
    appId,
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
  assert.equal(profile?.supplierTaxId, "DE123");
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE123");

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

test("a tax id belongs to the merchant, and waits for one when there is none", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  await setAppSupplierTaxId({ clientId: one, taxId: " DE1 " });
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE1");

  await link(one, account("live"), true);
  await link(two, account("live"), true);
  assert.equal((await getAppBillingConfig(two))?.supplierTaxId, "DE1");

  await setAppSupplierTaxId({ clientId: two, taxId: "DE2" });
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE2");
});

test("a tax id older code saved, or typed before joining a merchant, is kept", async (t) => {
  const { one, two, account } = await seedTwoApps(t);
  mockStripe(t, GERMAN_SELLER);
  const live = { accountId: account("live"), ...READY, expectedLivemode: true };
  await link(one, live.accountId, true);

  // Typed on an app with no account, which then joins a merchant without one.
  await setAppSupplierTaxId({ clientId: two, taxId: "DE1" });
  await link(two, live.accountId, true);
  await applyConnectedAccountWebhookUpdate(live);
  assert.equal((await getAppBillingConfig(one))?.supplierTaxId, "DE1");

  // Older code changes one app's column only.
  await upsertAppBillingConfig(one, { supplierTaxId: "DE2" });
  await applyConnectedAccountWebhookUpdate(live);
  for (const appId of [one, two]) {
    assert.equal((await getAppBillingConfig(appId))?.supplierTaxId, "DE2");
  }

  await setAppSupplierTaxId({ clientId: one, taxId: null });
  await applyConnectedAccountWebhookUpdate(live);
  for (const appId of [one, two]) {
    assert.equal((await getAppBillingConfig(appId))?.supplierTaxId, null);
  }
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

  await disconnectActiveMerchantAccount(two);
  const alone = await reassignAppOwner({ appId: one, newOwnerUserId: nextOwner });
  assert.equal(alone.ok, true);
  assert.equal(
    (await getProfileByAccount(account("live")))?.ownerUserId,
    nextOwner,
  );
});

test("closing an account removes the profiles no app uses", async () => {
  const userId = await createTestUser();
  const accountId = `acct_closed_${randomUUID().slice(0, 8)}`;
  await db.insert(merchantProfiles).values({
    id: randomUUID(),
    ownerUserId: userId,
    livemode: true,
    label: "Unused",
    stripeConnectedAccountId: accountId,
  });
  await purgeEmptyAccountUser(userId);
  assert.equal(await getProfileByAccount(accountId), null);
});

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
