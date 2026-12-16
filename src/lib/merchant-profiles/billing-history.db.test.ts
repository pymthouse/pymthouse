import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import { upsertAppBillingConfig } from "@/lib/openmeter/billing-profiles";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import {
  getMerchantConnectInvoiceLinksForAppUser,
  getMerchantPaidDebtThisCycleUsdMicros,
  listMerchantConnectInvoicesForAppUser,
} from "./billing-history";
import { upsertAppUserStripeCustomer } from "./customers";

const SANDBOX_KEY = "sk_test_billing_history";
const CUSTOMER = "cus_history";

function setEnv(t: TestContext, values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

/** A sandbox merchant app with one user who has a Stripe customer. */
async function seedMerchantUser(t: TestContext, ready: boolean) {
  // Without OpenMeter there is no pending-usage row, only what Stripe returns.
  setEnv(t, {
    STRIPE_SANDBOX_SECRET_KEY: SANDBOX_KEY,
    OPENMETER_URL: undefined,
    OPENMETER_API_KEY: undefined,
  });
  const app = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(app));
  const accountId = `acct_history_${randomUUID().slice(0, 8)}`;
  const externalUserId = `user_${randomUUID().slice(0, 8)}`;
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeLivemode: false,
    stripeConnectedAccountId: accountId,
    stripeChargesEnabled: ready,
    stripeDetailsSubmitted: ready,
  });
  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: accountId,
    stripeCustomerId: CUSTOMER,
  });
  return { accountId, user: { clientId: app.clientId, externalUserId } };
}

/** Answers Stripe GETs by path, and records what each request was signed with. */
function stubStripe(
  t: TestContext,
  answer: (url: URL) => unknown,
): Array<{ account: string | null; authorization: string | null }> {
  const requests: Array<{
    account: string | null;
    authorization: string | null;
  }> = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        account: headers.get("stripe-account"),
        authorization: headers.get("authorization"),
      });
      return Response.json(answer(new URL(String(input))));
    },
  );
  return requests;
}

test("billing history reads the app's own account, page by page, without counting a payment twice", async (t) => {
  const { accountId, user } = await seedMerchantUser(t, true);
  const now = Math.floor(Date.now() / 1000);
  const requests = stubStripe(t, (url) => {
    assert.equal(url.searchParams.get("customer"), CUSTOMER);
    if (url.pathname === "/v1/invoices") {
      return url.searchParams.get("starting_after") === "in_new"
        ? { data: [{ id: "in_old", status: "paid", total: 500, created: 1 }] }
        : {
            has_more: true,
            data: [
              {
                id: "in_new",
                status: "paid",
                total: 1250,
                created: now,
                customer: CUSTOMER,
              },
            ],
          };
    }
    assert.equal(url.pathname, "/v1/payment_intents");
    return {
      data: [
        {
          id: "pi_invoice",
          status: "succeeded",
          amount: 1250,
          created: now,
          invoice: "in_new",
          payment_method: { type: "card", card: { brand: "visa" } },
        },
        { id: "pi_topup", status: "succeeded", amount: 1000, created: now },
        { id: "pi_failed", status: "canceled", amount: 900, created: now },
      ],
    };
  });

  const history = await listMerchantConnectInvoicesForAppUser({
    ...user,
    page: 1,
    pageSize: 10,
  });
  assert.deepEqual(
    history.items.map((item) => [
      item.id,
      item.totalAmount,
      item.paymentMethodBrand ?? null,
    ]),
    [
      ["in_new", "12.50", "VISA"],
      ["pi_topup", "10.00", null],
      ["in_old", "5.00", null],
    ],
  );
  assert.equal(history.totalCount, 3);

  // This month: the $12.50 invoice and the $10 top-up, not the old invoice.
  assert.equal(await getMerchantPaidDebtThisCycleUsdMicros(user), 22_500_000n);

  assert.ok(requests.length > 0);
  for (const request of requests) {
    assert.deepEqual(request, {
      account: accountId,
      authorization: `Bearer ${SANDBOX_KEY}`,
    });
  }
});

test("invoice links are only given for the user's own invoice", async (t) => {
  const { user } = await seedMerchantUser(t, true);
  stubStripe(t, (url) => {
    const id = url.pathname.split("/").at(-1);
    return {
      id,
      customer: id?.endsWith("_other") ? "cus_someone_else" : CUSTOMER,
      hosted_invoice_url: "https://invoice.example/1",
      metadata: { pymthouse_auto_topup: "1" },
      latest_charge: { receipt_url: "https://receipt.example/1" },
    };
  });
  const links = (invoiceId: string) =>
    getMerchantConnectInvoiceLinksForAppUser({ ...user, invoiceId });

  assert.deepEqual(await links("in_mine"), {
    hostedInvoiceUrl: "https://invoice.example/1",
    invoicePdf: null,
  });
  assert.deepEqual(await links("pi_mine"), {
    hostedInvoiceUrl: "https://receipt.example/1",
    invoicePdf: null,
  });
  assert.equal(await links("in_other"), null);
  assert.equal(await links("pi_other"), null);
  assert.equal(await links(" "), null);
});

test("billing history never calls Stripe before the account can take payments", async (t) => {
  const { user } = await seedMerchantUser(t, false);
  const requests = stubStripe(t, () => ({}));
  assert.deepEqual(
    await listMerchantConnectInvoicesForAppUser({
      ...user,
      page: 1,
      pageSize: 10,
    }),
    { items: [], page: 1, pageSize: 10, totalCount: 0 },
  );
  assert.equal(await getMerchantPaidDebtThisCycleUsdMicros(user), 0n);
  assert.equal(
    await getMerchantConnectInvoiceLinksForAppUser({ ...user, invoiceId: "in_1" }),
    null,
  );
  assert.equal(requests.length, 0);
});
