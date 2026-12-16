import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import type { OpenMeter } from "@openmeter/sdk";
import { getAppMerchantAccount } from "@/lib/merchant-profiles/account";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import {
  prepareAppCustomerStripeBilling,
  upsertAppBillingConfig,
} from "./billing-profiles";
import { SETTLEMENT_CONNECT_ACCOUNT_KEY } from "./settlement-metadata";

const TEST_ENV = {
  OPENMETER_ROUTE_MODE: "self_hosted",
  STRIPE_SECRET_KEY: "sk_live_billing_profiles_test",
  STRIPE_SANDBOX_SECRET_KEY: "sk_test_billing_profiles_test",
};

test("a live payment settles on the live account after the app moved to sandbox", async (t) => {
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
  const client = {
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

  await prepareAppCustomerStripeBilling({
    client,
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
