import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import type { OpenMeter } from "@openmeter/sdk";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { developerApps } from "@/db/schema";
import { getAppMerchantAccount } from "@/lib/merchant-profiles/account";
import { linkAppToAccount } from "@/lib/merchant-profiles/app-link";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import { setAppSupplierTaxId } from "@/test-utils/supplier-tax-id";
import {
  prepareAppCustomerStripeBilling,
  upsertAppBillingConfig,
} from "./billing-profiles";
import {
  SETTLEMENT_CHARGE_MODEL_KEY,
  SETTLEMENT_CONNECT_ACCOUNT_KEY,
} from "./settlement-metadata";

const TEST_ENV = {
  OPENMETER_ROUTE_MODE: "self_hosted",
  STRIPE_SECRET_KEY: "sk_live_billing_profiles_test",
  STRIPE_SANDBOX_SECRET_KEY: "sk_test_billing_profiles_test",
};

async function seedApp(t: TestContext) {
  const previousEnv = Object.keys(TEST_ENV).map(
    (key) => [key, process.env[key]] as const,
  );
  Object.assign(process.env, TEST_ENV);
  const app = await seedDeveloperAppWithClient();
  t.after(async () => {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupTestApp(app);
  });
  return app;
}

/** An OpenMeter client that records the metadata stamped on customers. */
function stampingClient(
  stamped: Array<Record<string, string> | undefined>,
): OpenMeter {
  return {
    billing: { customers: { createOverride: async () => ({}) } },
    customers: {
      get: async (id: string) => ({ id, key: "eu_1", name: "User" }),
      update: async (
        _id: string,
        body: { metadata?: Record<string, string> },
      ) => {
        stamped.push(body.metadata);
      },
    },
  } as unknown as OpenMeter;
}

test("a live payment settles on the live account after the app moved to sandbox", async (t) => {
  const app = await seedApp(t);
  const suffix = randomUUID().slice(0, 8);
  const liveAccountId = `acct_test_live_${suffix}`;
  const sandboxAccountId = `acct_test_sandbox_${suffix}`;
  const stripeCalls: Array<{ url: string; authorization: string | null }> = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: RequestInfo | URL, init?: RequestInit) => {
      stripeCalls.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ id: liveAccountId });
    },
  );

  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    openmeterMerchantBillingProfileId: "prof_merchant",
    stripeLivemode: true,
    stripeConnectedAccountId: liveAccountId,
  });
  await switchMerchantConnectPlane({ clientId: app.clientId, livemode: false });
  await upsertAppBillingConfig(app.clientId, {
    stripeConnectedAccountId: sandboxAccountId,
  });
  assert.equal(
    (await getAppMerchantAccount(app.clientId))?.accountId,
    sandboxAccountId,
  );

  const stamped: Array<Record<string, string> | undefined> = [];
  await prepareAppCustomerStripeBilling({
    client: stampingClient(stamped),
    clientId: app.clientId,
    customerId: "cust_1",
    stripeLivemode: true,
  });

  assert.equal(stamped.length, 1);
  assert.equal(stamped[0]?.[SETTLEMENT_CONNECT_ACCOUNT_KEY], liveAccountId);
  assert.equal(stamped[0]?.stripe_livemode, "true");
  assert.deepEqual(stripeCalls, [
    {
      url: `https://api.stripe.com/v1/accounts/${liveAccountId}`,
      authorization: `Bearer ${TEST_ENV.STRIPE_SECRET_KEY}`,
    },
  ]);
});

test("a live payment after a move to sandbox uses the live merchant's tax id", async (t) => {
  const app = await seedApp(t);
  const suffix = randomUUID().slice(0, 8);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      country: "DE",
      business_type: "company",
      company: { name: "Live GmbH", tax_id_provided: false },
      charges_enabled: true,
      details_submitted: true,
    }),
  );
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    openmeterMerchantBillingProfileId: "prof_merchant",
  });
  for (const livemode of [false, true]) {
    await linkAppToAccount({
      appId: app.clientId,
      ownerId: app.userId,
      accountId: `acct_test_${livemode}_${suffix}`,
      livemode,
      onboardingMethod: "account_link",
    });
  }
  const setLiveTaxId = (taxId: string | null) =>
    setAppSupplierTaxId({ clientId: app.clientId, taxId, livemode: true });
  await setLiveTaxId("DE1");
  await switchMerchantConnectPlane({ clientId: app.clientId, livemode: false });

  const stamped: Array<Record<string, string> | undefined> = [];
  const settle = () =>
    prepareAppCustomerStripeBilling({
      client: stampingClient(stamped),
      clientId: app.clientId,
      customerId: "cust_1",
      stripeLivemode: true,
    });
  await settle();
  // Without it, a German seller cannot invoice and PymtHouse sells instead.
  await setLiveTaxId(null);
  await settle();
  // Nor with the sandbox tax id that older code leaves on the row when it moves
  // the app to live.
  await switchMerchantConnectPlane({ clientId: app.clientId, livemode: true });
  await upsertAppBillingConfig(app.clientId, { supplierTaxId: "DE2" });
  await settle();
  await upsertAppBillingConfig(app.clientId, { supplierTaxId: null });
  await switchMerchantConnectPlane({ clientId: app.clientId, livemode: false });
  // Older code gave the app to a new owner: the account is still the old one's.
  await setLiveTaxId("DE1");
  const nextOwner = await createTestUser();
  t.after(() => deleteTestUser(nextOwner));
  await db
    .update(developerApps)
    .set({ ownerId: nextOwner })
    .where(eq(developerApps.id, app.clientId));
  await settle();
  await db
    .update(developerApps)
    .set({ ownerId: app.userId })
    .where(eq(developerApps.id, app.clientId));

  assert.deepEqual(
    stamped.map((metadata) => metadata?.[SETTLEMENT_CHARGE_MODEL_KEY]),
    ["direct", "destination", "destination"],
  );
});
