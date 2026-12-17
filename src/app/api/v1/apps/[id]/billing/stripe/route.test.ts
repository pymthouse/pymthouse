import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Session } from "next-auth";

import { resetHostedOpenMeterClientForTests } from "@/lib/openmeter/client";
import { platformControlledFieldsError } from "@/lib/billing/platform-controlled-fields";
import {
  disconnectActiveMerchantAccount,
  handAppToOwner,
  linkAppToAccount,
} from "@/lib/merchant-profiles/app-link";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import {
  saveAccountFlags,
  saveMerchantTaxId,
} from "@/lib/merchant-profiles/profile-updates";
import { getProfileByAccount } from "@/lib/merchant-profiles/profiles";
import {
  resetBillingIdentityCache,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import { upsertAppBillingConfig } from "@/lib/openmeter/billing-profiles";
import {
  buildSandboxEndUserCustomerKey,
  isSandboxEndUserCustomerKey,
} from "@/lib/openmeter/customer-key";
import { setProviderAppSessionResolverForTests } from "@/lib/provider-apps";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUser,
  deleteTestUser,
  seedDeveloperAppWithClient,
  type SeededDeveloperApp,
} from "@/test-utils/fixtures";
import { setAppSupplierTaxId } from "@/test-utils/supplier-tax-id";

function installSession(app: SeededDeveloperApp, role: "developer" | "admin") {
  setProviderAppSessionResolverForTests(async () => {
    return {
      user: {
        id: app.userId,
        role,
      },
      expires: new Date(Date.now() + 3_600_000).toISOString(),
    } as Session;
  });
}

test.after(() => {
  setProviderAppSessionResolverForTests(null);
});

test("PATCH /billing/stripe rejects platform-controlled fields for non-admins", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const { PATCH } = await import("./route");

  for (const field of ["applicationFeeBps", "endUserCap"] as const) {
    const body =
      field === "applicationFeeBps"
        ? { applicationFeeBps: 0 }
        : { endUserCap: 1_000_000 };
    const res = await PATCH(
      new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }) as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
    assert.equal(res.status, 403, `${field} must 403 for non-admin`);
    const json = (await res.json()) as { error?: string };
    assert.equal(json.error, platformControlledFieldsError([field]));
  }
});

test("PATCH /billing/stripe allows platform-controlled fields for admins", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "admin");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const { PATCH } = await import("./route");
  const res = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endUserCap: 50,
        applicationFeeBps: 250,
      }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  // Admin clears the 403 guard. Downstream OpenMeter/Stripe may still fail
  // without live credentials — those are not authorization failures.
  assert.notEqual(res.status, 403);
});

test("PATCH stripeLivemode busts billing identity cache", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  const previousTtl = process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS;
  process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS = "300";
  installSession(app, "developer");
  t.after(async () => {
    if (previousTtl === undefined) {
      delete process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS;
    } else {
      process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS = previousTtl;
    }
    resetBillingIdentityCache();
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const endUserId = `ext-${randomUUID()}`;
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeLivemode: true,
  });
  resetBillingIdentityCache();
  const live = await resolveOpenMeterBillingIdentity({
    clientId: app.clientId,
    externalUserId: endUserId,
  });
  assert.equal(isSandboxEndUserCustomerKey(live.payerCustomerKey), false);

  const { PATCH } = await import("./route");
  const res = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripeLivemode: false }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(res.status, 200);

  const sandbox = await resolveOpenMeterBillingIdentity({
    clientId: app.clientId,
    externalUserId: endUserId,
  });
  assert.ok(isSandboxEndUserCustomerKey(sandbox.payerCustomerKey));
  assert.equal(
    sandbox.payerCustomerKey,
    buildSandboxEndUserCustomerKey(sandbox.actorEndUserId),
  );
});

test("PATCH stripeLivemode no-ops when linked account already matches", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, {
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_linked_live",
  });

  const { PATCH } = await import("./route");
  const res = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripeLivemode: true }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { stripeLivemode?: boolean };
  assert.equal(json.stripeLivemode, true);
});

test("PATCH stripeLivemode parks the linked account and restores it on the way back", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, {
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_linked_live",
    stripeChargesEnabled: true,
    stripeDetailsSubmitted: true,
  });

  const { PATCH } = await import("./route");
  const patchLivemode = async (stripeLivemode: boolean) =>
    PATCH(
      new Request(
        `http://localhost/api/v1/apps/${app.clientId}/billing/stripe`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stripeLivemode }),
        },
      ) as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );

  const toSandbox = await patchLivemode(false);
  assert.equal(toSandbox.status, 200);
  const sandboxJson = (await toSandbox.json()) as {
    stripeLivemode?: boolean;
    stripeConnectedAccountId?: string | null;
    stripeLivemodeSwitch?: { changed?: boolean; accountId?: string | null };
    connectPlanes?: { live?: { stripeConnectedAccountId?: string } | null };
  };
  assert.equal(sandboxJson.stripeLivemode, false);
  // Sandbox was never onboarded, so the active account clears...
  assert.equal(sandboxJson.stripeConnectedAccountId, null);
  assert.equal(sandboxJson.stripeLivemodeSwitch?.changed, true);
  assert.equal(sandboxJson.stripeLivemodeSwitch?.accountId, null);
  // ...while the live plane keeps its onboarding.
  assert.equal(
    sandboxJson.connectPlanes?.live?.stripeConnectedAccountId,
    "acct_linked_live",
  );

  const backToLive = await patchLivemode(true);
  assert.equal(backToLive.status, 200);
  const liveJson = (await backToLive.json()) as {
    stripeLivemode?: boolean;
    stripeConnectedAccountId?: string | null;
  };
  assert.equal(liveJson.stripeLivemode, true);
  assert.equal(liveJson.stripeConnectedAccountId, "acct_linked_live");
});

test("PATCH with a tax id and a plane saves the tax id for the plane it moves to", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline");
  });
  const account = (name: string) => `acct_${name}_${app.clientId}`;
  for (const livemode of [false, true]) {
    await linkAppToAccount({
      appId: app.clientId,
      accountId: account(livemode ? "live" : "sandbox"),
      livemode,
      onboardingMethod: "account_link",
    });
  }
  await setAppSupplierTaxId({ clientId: app.clientId, taxId: "DE-LIVE" });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stripeLivemode: false, supplierTaxId: "DE-TEST" }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).supplierTaxId, "DE-TEST");
  const taxId = async (name: string) =>
    (await getProfileByAccount(account(name)))?.supplierTaxId;
  assert.equal(await taxId("sandbox"), "DE-TEST");
  assert.equal(await taxId("live"), "DE-LIVE");
});

test("PATCH with a tax id for a plane without an account changes nothing", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  await linkAppToAccount({
    appId: app.clientId,
    accountId: `acct_sandbox_${app.clientId}`,
    livemode: false,
    onboardingMethod: "account_link",
  });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stripeLivemode: true,
        supplierTaxId: "DE1",
        softNegativeUsdMicros: "5000000",
      }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Connect a live Stripe account/);
  const { getAppBillingConfig } = await import(
    "@/lib/openmeter/billing-profiles"
  );
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeLivemode, false);
  assert.equal(config?.supplierTaxId, null);
  assert.equal(config?.softNegativeUsdMicros, null);
});

/** PATCH a tax id and a setting, with `meanwhile` happening while OpenMeter answers. */
async function patchWhileOpenMeterAnswers(
  t: TestContext,
  meanwhile: (app: SeededDeveloperApp, sandboxAccountId: string) => Promise<unknown>,
) {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  const routeMode = process.env.OPENMETER_ROUTE_MODE;
  process.env.OPENMETER_ROUTE_MODE = "self_hosted";
  // The client keeps the fetch it was made with.
  resetHostedOpenMeterClientForTests();
  t.after(async () => {
    resetHostedOpenMeterClientForTests();
    if (routeMode === undefined) delete process.env.OPENMETER_ROUTE_MODE;
    else process.env.OPENMETER_ROUTE_MODE = routeMode;
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  const account = (name: string) => `acct_${name}_${app.clientId}`;
  for (const livemode of [true, false]) {
    await linkAppToAccount({
      appId: app.clientId,
      accountId: account(livemode ? "live" : "sandbox"),
      livemode,
      onboardingMethod: "account_link",
    });
  }
  await upsertAppBillingConfig(app.clientId, {
    openmeterStripeAppId: "stripe_app",
    openmeterBillingProfileId: "prof_tenant",
    progressiveBilling: true,
  });
  let happened = false;
  t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request);
    if (!url.includes("prof_tenant")) {
      throw new Error("offline");
    }
    if (!happened) {
      happened = true;
      await meanwhile(app, account("sandbox"));
    }
    return Response.json({ id: "prof_tenant", name: "Tenant" });
  });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ progressiveBilling: false, supplierTaxId: "DE1" }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(happened, true);
  const { getAppBillingConfig } = await import(
    "@/lib/openmeter/billing-profiles"
  );
  const taxId = async (name: string) =>
    (await getProfileByAccount(account(name)))?.supplierTaxId;
  return {
    status: response.status,
    sandboxTaxId: await taxId("sandbox"),
    liveTaxId: await taxId("live"),
    progressiveBilling: (await getAppBillingConfig(app.clientId))
      ?.progressiveBilling,
  };
}

for (const [meanwhile, change] of [
  [
    "switches to live",
    ({ clientId }: SeededDeveloperApp) =>
      switchMerchantConnectPlane({ clientId, livemode: true }),
  ],
  [
    "disconnects",
    ({ clientId }: SeededDeveloperApp) =>
      disconnectActiveMerchantAccount(clientId),
  ],
] as const) {
  test(`PATCH saves the tax id for the merchant it was for if the app ${meanwhile} meanwhile`, async (t) => {
    assert.deepEqual(await patchWhileOpenMeterAnswers(t, change), {
      status: 200,
      sandboxTaxId: "DE1",
      liveTaxId: null,
      progressiveBilling: false,
    });
  });
}

test("PATCH stores nothing if the app goes to a new owner meanwhile, whose tax id stays", async (t) => {
  const result = await patchWhileOpenMeterAnswers(t, async (app, accountId) => {
    const newOwnerId = await createTestUser();
    // After the app's own cleanup, which removes it first.
    t.after(() => deleteTestUser(newOwnerId));
    assert.equal(await handAppToOwner(app.clientId, newOwnerId), true);
    await saveMerchantTaxId(
      { ownerId: newOwnerId, accountId, livemode: false },
      "NEW-OWNER",
    );
  });

  assert.deepEqual(result, {
    status: 409,
    sandboxTaxId: "NEW-OWNER",
    liveTaxId: null,
    progressiveBilling: true,
  });
});

for (const { meanwhile, change, status, error } of [
  {
    meanwhile: "app switches plane",
    change: ({ clientId }: SeededDeveloperApp) =>
      switchMerchantConnectPlane({ clientId, livemode: true }),
    status: 409,
    error: /changed meanwhile/,
  },
  {
    meanwhile: "account is restricted",
    change: ({ userId }: SeededDeveloperApp, accountId: string) =>
      saveAccountFlags(
        userId,
        { accountId, livemode: false },
        { chargesEnabled: false, payoutsEnabled: true, detailsSubmitted: true },
      ),
    status: 400,
    error: /requires a ready Stripe Connected Account/,
  },
]) {
  test(`PATCH to merchant billing is refused if the ${meanwhile} while Stripe answers`, async (t) => {
    const app = await seedDeveloperAppWithClient({ status: "approved" });
    installSession(app, "developer");
    const keys = ["STRIPE_SECRET_KEY", "STRIPE_SANDBOX_SECRET_KEY"] as const;
    const previous = keys.map((key) => process.env[key]);
    process.env.STRIPE_SECRET_KEY = "sk_live_unit_patch";
    process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_unit_patch";
    t.after(async () => {
      keys.forEach((key, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      setProviderAppSessionResolverForTests(null);
      await cleanupTestApp(app);
    });
    const account = (name: string) => `acct_${name}_${app.clientId}`;
    for (const livemode of [true, false]) {
      const accountId = account(livemode ? "live" : "sandbox");
      await linkAppToAccount({
        appId: app.clientId,
        accountId,
        livemode,
        onboardingMethod: "account_link",
      });
      await saveAccountFlags(app.userId, { accountId, livemode }, {
        chargesEnabled: true,
        payoutsEnabled: true,
        detailsSubmitted: true,
      });
    }
    let happened = false;
    t.mock.method(globalThis, "fetch", async () => {
      if (!happened) {
        happened = true;
        await change(app, account("sandbox"));
      }
      return Response.json({
        country: "US",
        business_type: "company",
        company: { name: "Acme" },
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
      });
    });

    const { PATCH } = await import("./route");
    const response = await PATCH(
      new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ billingMode: "merchant", supplierTaxId: "DE1" }),
      }) as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );

    assert.equal(happened, true);
    assert.equal(response.status, status);
    assert.match((await response.json()).error, error);
    for (const name of ["sandbox", "live"]) {
      assert.equal((await getProfileByAccount(account(name)))?.supplierTaxId, null);
    }
    const { getAppBillingConfig } = await import(
      "@/lib/openmeter/billing-profiles"
    );
    assert.notEqual((await getAppBillingConfig(app.clientId))?.billingMode, "merchant");
  });
}

test("PATCH with a tax id and merchant billing but no account is a 409 too", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        billingMode: "merchant",
        supplierTaxId: "DE1",
        softNegativeUsdMicros: "5000000",
      }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );

  assert.equal(response.status, 409);
  const { getAppBillingConfig } = await import(
    "@/lib/openmeter/billing-profiles"
  );
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.softNegativeUsdMicros ?? null, null);
  assert.notEqual(config?.billingMode, "merchant");
});

test("PATCH does not save the tax id when the settings before it fail", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline");
  });
  const accountId = `acct_sandbox_${app.clientId}`;
  await linkAppToAccount({
    appId: app.clientId,
    accountId,
    livemode: false,
    onboardingMethod: "account_link",
  });
  await upsertAppBillingConfig(app.clientId, {
    openmeterStripeAppId: "stripe_app",
    openmeterBillingProfileId: "prof_tenant",
    progressiveBilling: true,
  });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ progressiveBilling: false, supplierTaxId: "DE1" }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );

  assert.notEqual(response.status, 200);
  assert.equal((await getProfileByAccount(accountId))?.supplierTaxId, null);
});

test("PATCH rejects billingMode and stripeLivemode in the same body", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, {
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_combo_live",
    stripeChargesEnabled: true,
    stripeDetailsSubmitted: true,
  });

  const { PATCH } = await import("./route");
  const res = await PATCH(
    new Request(`http://localhost/api/v1/apps/${app.clientId}/billing/stripe`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        billingMode: "merchant",
        stripeLivemode: false,
      }),
    }) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(res.status, 400);
  const json = (await res.json()) as { error?: string };
  assert.match(json.error ?? "", /Cannot change billingMode and stripeLivemode/);

  // Neither field applied — still on the live plane, still owner_rollup.
  const { getAppBillingConfig } = await import(
    "@/lib/openmeter/billing-profiles"
  );
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeLivemode, true);
  assert.equal(config?.stripeConnectedAccountId, "acct_combo_live");
  assert.equal(config?.billingMode ?? "owner_rollup", "owner_rollup");
});

test("POST /billing/stripe/connect rejects non-boolean stripeLivemode", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const { POST } = await import("./connect/route");
  const res = await POST(
    new Request(
      `http://localhost/api/v1/apps/${app.clientId}/billing/stripe/connect`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "account_link", stripeLivemode: "true" }),
      },
    ) as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(res.status, 400);
  const json = (await res.json()) as { error?: string };
  assert.equal(json.error, "stripeLivemode must be a boolean");
});

test("POST /billing/stripe/dashboard-link needs an account and a billing manager", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  const { POST } = await import("./dashboard-link/route");
  const post = () =>
    POST(
      new Request(
        `http://localhost/api/v1/apps/${app.clientId}/billing/stripe/dashboard-link`,
        { method: "POST" },
      ) as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );

  setProviderAppSessionResolverForTests(async () => null);
  assert.equal((await post()).status, 404);

  installSession(app, "developer");
  assert.equal((await post()).status, 409);

  await upsertAppBillingConfig(app.clientId, {
    stripeLivemode: false,
    stripeConnectedAccountId: "acct_sandbox",
  });
  const savedKey = process.env.STRIPE_SANDBOX_SECRET_KEY;
  process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_sandbox";
  t.after(() => {
    if (savedKey === undefined) delete process.env.STRIPE_SANDBOX_SECRET_KEY;
    else process.env.STRIPE_SANDBOX_SECRET_KEY = savedKey;
  });
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      "Bearer sk_test_sandbox",
    );
    return Response.json({ type: "standard" });
  });
  const res = await post();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { url: "https://dashboard.stripe.com/" });
});
