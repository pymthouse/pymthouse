import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { linkAppToAccount } from "@/lib/merchant-profiles/app-link";
import { upsertAppUserStripeCustomer } from "@/lib/merchant-profiles/customers";
import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import { upsertAppBillingConfig } from "@/lib/openmeter/billing-profiles";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  seedDeveloperAppWithClient,
  type SeededDeveloperApp,
} from "@/test-utils/fixtures";
import {
  installProviderAppSessionAuth,
  uninstallProviderAppSessionAuth,
} from "@/test-utils/provider-app-session-auth";
import { GET } from "./route";

let authorizedApp: SeededDeveloperApp | null = null;
installProviderAppSessionAuth(() => authorizedApp);
test.after(() => uninstallProviderAppSessionAuth());

const ENV = {
  STRIPE_SECRET_KEY: "sk_live_invoice_links",
  OPENMETER_URL: "http://openmeter.test",
  OPENMETER_API_KEY: "om_test_key",
  OPENMETER_TEST_LIVE: "1",
};

test("an app that now covers usage still opens invoices its users paid the merchant", async (t) => {
  const previous = Object.keys(ENV).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, ENV);
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  authorizedApp = app;
  t.after(async () => {
    authorizedApp = null;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupTestApp(app);
  });

  const accountId = `acct_${randomUUID().slice(0, 8)}`;
  await linkAppToAccount({
    appId: app.clientId,
    ownerId: await getAppOwnerId(app.clientId),
    accountId,
    livemode: true,
    onboardingMethod: "account_link",
  });
  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId: "user_1",
    stripeConnectedAccountId: accountId,
    stripeCustomerId: "cus_1",
  });
  await upsertAppBillingConfig(app.clientId, { billingMode: "owner_rollup" });

  // OpenMeter's invoice id → the Stripe invoice and the account that has it.
  const invoices = [
    { id: "om_merchant", stripeId: "in_merchant", account: accountId },
    { id: "om_platform", stripeId: "in_platform", account: null },
    // On an account the app's merchant has closed or taken away from us.
    { id: "om_gone", stripeId: "in_gone", account: "acct_gone" },
  ];
  let merchantAccountDown = false;
  let openMeterDown = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.host === "api.stripe.com") {
        const account = request.headers.get("stripe-account");
        if (account && merchantAccountDown) {
          return Response.json({ error: { message: "down" } }, { status: 500 });
        }
        const invoice = invoices.find(
          (row) =>
            row.account === account && url.pathname === `/v1/invoices/${row.stripeId}`,
        );
        return invoice
          ? Response.json({
              id: invoice.stripeId,
              customer: "cus_1",
              hosted_invoice_url: `https://invoice.example/${invoice.stripeId}`,
            })
          : Response.json({ error: { message: "No such invoice" } }, { status: 404 });
      }
      if (openMeterDown) {
        return Response.json({ title: "down" }, { status: 500 });
      }
      if (url.pathname.startsWith("/api/v1/customers/")) {
        const key = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        return Response.json({ id: "cust_1", key });
      }
      if (url.pathname.endsWith("/billing/invoices")) {
        return Response.json({
          items: invoices.map(({ id, stripeId }) => ({
            id,
            customer: { id: "cust_1" },
            externalIds: { invoicing: stripeId },
          })),
        });
      }
      throw new Error(`unexpected request: ${request.method} ${request.url}`);
    },
  );

  const open = async (invoiceId: string) => {
    const response = await GET(
      new NextRequest(`http://localhost/invoices/${invoiceId}/hosted-url`),
      {
        params: Promise.resolve({
          id: app.clientId,
          externalUserId: "user_1",
          invoiceId,
        }),
      },
    );
    return [response.status, (await response.json()).hostedInvoiceUrl];
  };

  assert.deepEqual(await open("om_merchant"), [
    200,
    "https://invoice.example/in_merchant",
  ]);
  assert.deepEqual(await open("om_platform"), [
    200,
    "https://invoice.example/in_platform",
  ]);

  assert.deepEqual(await open("om_gone"), [404, undefined]);

  // The id the invoice list gave out while the app's users paid the merchant.
  openMeterDown = true;
  assert.deepEqual(await open("in_merchant"), [
    200,
    "https://invoice.example/in_merchant",
  ]);
  // Nothing says this user was billed for it.
  assert.deepEqual(await open("in_platform"), [404, undefined]);
  openMeterDown = false;

  merchantAccountDown = true;
  assert.deepEqual(await open("om_platform"), [
    200,
    "https://invoice.example/in_platform",
  ]);
  assert.deepEqual(await open("om_merchant"), [503, undefined]);
  assert.deepEqual(await open("in_merchant"), [503, undefined]);
});
