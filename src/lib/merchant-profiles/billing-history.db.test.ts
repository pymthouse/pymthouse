import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { billingCustomers, developerApps } from "@/db/schema";
import { getUnbilledDebtDetails } from "@/lib/billing/unbilled-debt";
import { calendarMonthBoundsUtc } from "@/lib/billing-utils";
import {
  __testSetHostedOpenMeterClient,
  resetHostedOpenMeterClientForTests,
} from "@/lib/openmeter/client";
import { upsertAppBillingConfig } from "@/lib/openmeter/billing-profiles";
import { resetBillingIdentityCache } from "@/lib/openmeter/billing-identity";
import { resetEnsuredCustomerCacheForTests } from "@/lib/openmeter/customers";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import {
  getMerchantConnectInvoiceLinksForAppUser,
  getMerchantPaidDebtThisCycleUsdMicros,
  listMerchantConnectInvoicesForAppUser,
} from "./billing-history";
import { disconnectActiveMerchantAccount, linkAppToAccount } from "./app-link";
import { upsertAppUserStripeCustomer } from "./customers";
import { getAppOwnerId } from "./owner-profiles";
import { switchMerchantConnectPlane } from "./plane-switch";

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
        ? { data: [{ id: "in_old", status: "paid", total: 500, created: 1, currency: "usd" }] }
        : {
            has_more: true,
            data: [
              {
                id: "in_new",
                status: "paid",
                total: 1250,
                created: now,
                customer: CUSTOMER,
                currency: "usd",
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
          currency: "usd",
          payment_method: { type: "card", card: { brand: "visa" } },
        },
        { id: "pi_topup", status: "succeeded", amount: 1000, created: now, currency: "usd" },
        { id: "pi_failed", status: "canceled", amount: 900, created: now, currency: "usd" },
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

/**
 * An app whose user has one $10 invoice on each account they have been a customer
 * on: `first`, then `second`, which replaced it. Accounts in `failing` answer
 * with that status instead.
 */
async function seedReplacedAccount(
  t: TestContext,
  failing: Record<string, number> = {},
) {
  setEnv(t, {
    STRIPE_SECRET_KEY: "sk_live_billing_history",
    STRIPE_SANDBOX_SECRET_KEY: SANDBOX_KEY,
    OPENMETER_URL: undefined,
    OPENMETER_API_KEY: undefined,
  });
  const app = await seedDeveloperAppWithClient();
  t.after(() => cleanupTestApp(app));
  await upsertAppBillingConfig(app.clientId, { billingMode: "merchant" });
  const user = { clientId: app.clientId, externalUserId: "user_1" };
  const suffix = randomUUID().slice(0, 8);
  const nameOf = (accountId: string | null) => accountId?.split("_")[1] ?? "";
  const monthStart = new Date(calendarMonthBoundsUtc(new Date()).start).getTime() / 1000;

  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const name = nameOf(new Headers(init?.headers).get("stripe-account"));
      const url = new URL(String(input));
      if (failing[name]) {
        return Response.json(
          { error: { message: "refused" } },
          { status: failing[name] },
        );
      }
      const invoice = {
        id: `in_${name}`,
        status: "paid",
        total: 1000,
        created: monthStart + (name === "first" ? 60 : 120),
        customer: `cus_${name}`,
        currency: "usd",
        hosted_invoice_url: `https://invoice.example/${name}`,
      };
      if (url.pathname === "/v1/invoices") {
        assert.equal(url.searchParams.get("customer"), `cus_${name}`);
        return Response.json({ data: [invoice] });
      }
      if (url.pathname === "/v1/payment_intents") {
        return Response.json({ data: [] });
      }
      if (url.pathname === `/v1/invoices/${invoice.id}`) {
        return Response.json(invoice);
      }
      if (url.pathname.startsWith("/v1/invoices/")) {
        return Response.json(
          { error: { message: "No such invoice" } },
          { status: 404 },
        );
      }
      return Response.json({});
    },
  );

  const connect = async (name: string, livemode: boolean) => {
    const accountId = `acct_${name}_${suffix}`;
    await linkAppToAccount({
      appId: app.clientId,
      ownerId: await getAppOwnerId(app.clientId),
      accountId,
      livemode,
      onboardingMethod: "account_link",
    });
    await upsertAppUserStripeCustomer({
      ...user,
      stripeConnectedAccountId: accountId,
      stripeCustomerId: `cus_${name}`,
    });
  };
  await connect("first", true);
  await connect("second", true);

  return {
    user,
    connect,
    ids: async () => {
      const { items } = await listMerchantConnectInvoicesForAppUser({
        ...user,
        page: 1,
        pageSize: 10,
      });
      return items.map(({ id }) => id);
    },
    partial: async () => {
      const { partial } = await listMerchantConnectInvoicesForAppUser({
        ...user,
        page: 1,
        pageSize: 10,
      });
      return partial;
    },
    link: async (invoiceId: string) => {
      const links = await getMerchantConnectInvoiceLinksForAppUser({
        ...user,
        invoiceId,
      });
      return links?.hostedInvoiceUrl ?? null;
    },
  };
}

test("invoices from an account the app replaced stay in the history", async (t) => {
  const { user, ids, link } = await seedReplacedAccount(t);

  assert.deepEqual(await ids(), ["in_second", "in_first"]);
  assert.equal(await link("in_first"), "https://invoice.example/first");
  assert.equal(await link("in_second"), "https://invoice.example/second");
  assert.equal(await link("in_unknown"), null);
  // $10 paid on each this month.
  assert.equal(await getMerchantPaidDebtThisCycleUsdMicros(user), 20_000_000n);
});

test("invoices stay when the app disconnects its account", async (t) => {
  const { user, ids, link } = await seedReplacedAccount(t);

  await disconnectActiveMerchantAccount(user.clientId);

  assert.deepEqual(await ids(), ["in_second", "in_first"]);
  assert.equal(await link("in_second"), "https://invoice.example/second");
});

test("sandbox and live invoices are never mixed", async (t) => {
  const { user, connect, ids, link } = await seedReplacedAccount(t);
  await connect("sandbox", false);

  assert.deepEqual(await ids(), ["in_sandbox"]);
  assert.equal(await link("in_first"), null);

  await switchMerchantConnectPlane({ clientId: user.clientId, livemode: true });
  assert.deepEqual(await ids(), ["in_second", "in_first"]);
});

test("a former account that revoked our access does not hide the other invoices", async (t) => {
  const { ids, link, partial } = await seedReplacedAccount(t, { first: 403 });

  assert.deepEqual(await ids(), ["in_second"]);
  assert.equal(await link("in_second"), "https://invoice.example/second");
  assert.equal(await link("in_first"), null);
  // The surviving rows cannot represent the failed account's money: the list
  // must report itself partial so consumers suppress running balances.
  assert.equal(await partial(), true);
});

test("a complete history read is not marked partial", async (t) => {
  const { partial } = await seedReplacedAccount(t);
  assert.equal(await partial(), false);
});

test("an account that cannot answer is an error, not a missing invoice", async (t) => {
  const { ids, link } = await seedReplacedAccount(t, { second: 503 });

  await assert.rejects(ids(), /503/);
  await assert.rejects(link("in_second"), /503/);
  assert.equal(await link("in_first"), "https://invoice.example/first");
});

test("losing access to the current account is an error, not a missing invoice", async (t) => {
  const { link } = await seedReplacedAccount(t, { second: 403 });

  await assert.rejects(link("in_second"), /403/);
  assert.equal(await link("in_first"), "https://invoice.example/first");
});

test("a previous owner's account that revoked our access does not hide the other invoices", async (t) => {
  const { user, ids, link } = await seedReplacedAccount(t, { second: 403 });
  const owner = await getAppOwnerId(user.clientId);
  const nextOwner = await createTestUser();
  // What older code does: the account stays on the app.
  const setOwner = (ownerId: string) =>
    db
      .update(developerApps)
      .set({ ownerId })
      .where(eq(developerApps.id, user.clientId));
  await setOwner(nextOwner);

  try {
    assert.deepEqual(await ids(), ["in_first"]);
    assert.equal(await link("in_second"), null);
  } finally {
    await setOwner(owner);
    await deleteTestUser(nextOwner);
  }
});

test("an account Stripe restricted still shows its invoices", async (t) => {
  const { user } = await seedMerchantUser(t, false);
  stubStripe(t, (url) =>
    url.pathname === "/v1/invoices"
      ? { data: [{ id: "in_1", status: "open", total: 500, created: 1 }] }
      : { data: [] },
  );

  const { items } = await listMerchantConnectInvoicesForAppUser({
    ...user,
    page: 1,
    pageSize: 10,
  });

  assert.deepEqual(
    items.map(({ id }) => id),
    ["in_1"],
  );
});

test("billing history does not call Stripe for a user who was never a customer", async (t) => {
  const { user } = await seedMerchantUser(t, true);
  const stranger = { ...user, externalUserId: "never_paid" };
  const requests = stubStripe(t, () => ({}));

  assert.deepEqual(
    await listMerchantConnectInvoicesForAppUser({
      ...stranger,
      page: 1,
      pageSize: 10,
    }),
    { items: [], page: 1, pageSize: 10, totalCount: 0, partial: false },
  );
  assert.equal(await getMerchantPaidDebtThisCycleUsdMicros(stranger), 0n);
  assert.equal(
    await getMerchantConnectInvoiceLinksForAppUser({
      ...stranger,
      invoiceId: "in_1",
    }),
    null,
  );
  assert.equal(requests.length, 0);
});

test("owner rollup never bills a user for the shared owner wallet", async (t) => {
  setEnv(t, {
    OPENMETER_URL: "http://openmeter.test",
    OPENMETER_API_KEY: "om_test_key",
    OPENMETER_ROUTE_MODE: "self_hosted",
    OPENMETER_TEST_LIVE: "1",
    STRIPE_SECRET_KEY: "sk_live_billing_history",
  });
  const app = await seedDeveloperAppWithClient();
  t.after(async () => {
    await db
      .delete(billingCustomers)
      .where(eq(billingCustomers.clientId, app.clientId));
    await cleanupTestApp(app);
  });
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "owner_rollup",
    connectPaymentsOnly: true,
  });
  resetBillingIdentityCache();
  resetEnsuredCustomerCacheForTests();

  // OpenMeter says the shared owner wallet carries a $50 gathering invoice.
  const ownerCustomerId = `cust_owner_${randomUUID().slice(0, 8)}`;
  __testSetHostedOpenMeterClient({
    customers: {
      get: async (key: string) => ({
        id: ownerCustomerId,
        key,
        usageAttribution: { subjectKeys: [key] },
        metadata: { pymthouse_owner_user_id: key },
      }),
      update: async () => ({}),
      listSubscriptions: async () => ({ items: [] }),
    },
    billing: {
      invoices: {
        list: async () => ({
          totalCount: 1,
          page: 1,
          pageSize: 50,
          items: [
            {
              id: "in_owner_gathering",
              status: "gathering",
              customer: { id: ownerCustomerId },
              totals: { total: "50.00" },
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      },
    },
  } as never);
  t.after(() => {
    resetHostedOpenMeterClientForTests();
    resetBillingIdentityCache();
    resetEnsuredCustomerCacheForTests();
  });

  const stranger = { clientId: app.clientId, externalUserId: "never_paid" };
  const requests = stubStripe(t, () => ({}));

  // The owner wallet really does carry $50 of gathering debt, on the shared
  // owner rail — not this user's.
  const ownerDebt = await getUnbilledDebtDetails(stranger);
  assert.equal(ownerDebt.ownerCostRail, true);
  assert.equal(ownerDebt.usdMicros, 50_000_000n);

  // It must never surface as a pending-usage row on this user's history, and
  // a user who was never a customer still lists nothing from Stripe.
  const result = await listMerchantConnectInvoicesForAppUser({
    ...stranger,
    page: 1,
    pageSize: 10,
  });
  assert.deepEqual(result.items, []);
  assert.equal(result.totalCount, 0);
  assert.equal(requests.length, 0);
});
