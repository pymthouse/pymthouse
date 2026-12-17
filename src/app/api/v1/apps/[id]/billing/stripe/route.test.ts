import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { eq } from "drizzle-orm";
import type { Session } from "next-auth";

import { db } from "@/db/index";
import { developerApps, users } from "@/db/schema";
import { platformControlledFieldsError } from "@/lib/billing/platform-controlled-fields";
import {
  handAppToOwner,
  linkAppToAccount,
} from "@/lib/merchant-profiles/app-link";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import {
  saveAccountFlags,
  saveStripeSupplier,
} from "@/lib/merchant-profiles/profile-updates";
import { getProfileByAccount } from "@/lib/merchant-profiles/profiles";
import {
  resetBillingIdentityCache,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import {
  getAppBillingConfig,
  upsertAppBillingConfig,
} from "@/lib/openmeter/billing-profiles";
import { __testSetHostedOpenMeterClient } from "@/lib/openmeter/client";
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
      ownerId: app.userId,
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
    ownerId: app.userId,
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
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeLivemode, false);
  assert.equal(config?.supplierTaxId, null);
  assert.equal(config?.softNegativeUsdMicros, null);
});

test("PATCH refuses to mix progressive billing with a tax, payer or plane change", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });

  const { PATCH } = await import("./route");
  for (const change of [
    { supplierTaxId: "DE1" },
    { billingMode: "owner_rollup" },
    { stripeLivemode: true },
  ]) {
    const response = await PATCH(
      { json: async () => ({ progressiveBilling: false, ...change }) } as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /progressiveBilling/);
  }
});

test("PATCH cannot change billing settings or switch planes after an owner transfer", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  const newOwnerId = await createTestUser();
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
    await deleteTestUser(newOwnerId);
  });
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeLivemode: false,
    softNegativeUsdMicros: "5000000",
    openmeterStripeAppId: "stripe_app",
    openmeterBillingProfileId: "profile",
  });
  const remote = t.mock.fn(async () => {
    throw new Error("unexpected remote write");
  });
  __testSetHostedOpenMeterClient({
    billing: { profiles: { get: remote } },
  } as never);
  t.after(() => __testSetHostedOpenMeterClient(null));

  const { PATCH } = await import("./route");
  for (const body of [
    { billingMode: "owner_rollup", softNegativeUsdMicros: "0" },
    { stripeLivemode: true },
    { invoiceLeadUsdMicros: "3000000" },
    { progressiveBilling: false, softNegativeUsdMicros: "0" },
  ]) {
    const response = await PATCH(
      {
        json: async () => {
          assert.equal(await handAppToOwner({ id: app.clientId, ownerId: app.userId }, newOwnerId), true);
          return body;
        },
      } as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
    assert.equal(response.status, 409);
    const row = await getAppBillingConfig(app.clientId);
    assert.equal(row?.billingMode, "merchant");
    assert.equal(row.stripeLivemode, false);
    assert.equal(row.softNegativeUsdMicros, "5000000");
    assert.equal(row.invoiceLeadUsdMicros, null);
    assert.equal(row.progressiveBilling, true);
    assert.equal(remote.mock.callCount(), 0);
    assert.equal(await handAppToOwner({ id: app.clientId, ownerId: newOwnerId }, app.userId), true);
  }
});

test("PATCH saves overage changes together and rolls them back if progressive billing fails", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  t.after(async () => {
    __testSetHostedOpenMeterClient(null);
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  await upsertAppBillingConfig(app.clientId, {
    openmeterStripeAppId: "stripe_app",
    openmeterBillingProfileId: "profile",
  });
  const { PATCH } = await import("./route");
  const save = () =>
    PATCH(
      {
        json: async () => ({
          progressiveBilling: false,
          softNegativeUsdMicros: "5000000",
        }),
      } as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
  const update = t.mock.fn(async () => {});
  update.mock.mockImplementationOnce(async () => {
    throw new Error("Cannot reach OpenMeter");
  });
  __testSetHostedOpenMeterClient({
    billing: { profiles: { get: async () => ({ id: "profile" }), update } },
  } as never);
  assert.equal((await save()).status, 503);
  const before = await getAppBillingConfig(app.clientId);
  assert.equal(before?.progressiveBilling, true);
  assert.equal(before.softNegativeUsdMicros, null);
  const response = await save();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.progressiveBilling, false);
  assert.equal(result.softNegativeUsdMicros, "5000000");
  assert.equal(update.mock.callCount(), 2);
});

test("a supplier outage does not report a committed merchant switch as failed", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  const previousKey = process.env.STRIPE_SECRET_KEY;
  const previousTtl = process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS;
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_patch";
  process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS = "300";
  resetBillingIdentityCache();
  t.after(async () => {
    if (previousTtl === undefined)
      delete process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS;
    else process.env.BILLING_IDENTITY_CACHE_TTL_SECONDS = previousTtl;
    resetBillingIdentityCache();
    if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousKey;
    __testSetHostedOpenMeterClient(null);
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
  });
  const live = { accountId: `acct_live_${app.clientId}`, livemode: true };
  await linkAppToAccount({
    appId: app.clientId,
    ownerId: app.userId,
    ...live,
    onboardingMethod: "account_link",
  });
  await saveAccountFlags(app.userId, live, {
    chargesEnabled: true,
    payoutsEnabled: true,
    detailsSubmitted: true,
  });
  await upsertAppBillingConfig(app.clientId, {
    openmeterMerchantBillingProfileId: "prof_seller",
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      country: "DE",
      business_type: "company",
      company: { name: "Acme" },
      charges_enabled: true,
      details_submitted: true,
    }),
  );
  // Prime the target mode too. A different cache key alone would hide a missed reset.
  const resolvePayer = () =>
    resolveOpenMeterBillingIdentity({
      clientId: app.clientId,
      externalUserId: "test-buyer",
      billingMode: "merchant",
    });
  const cached = await resolvePayer();
  assert.equal(await resolvePayer(), cached);
  const attempted: { code: string; reusedCache: boolean }[] = [];
  __testSetHostedOpenMeterClient({
    billing: {
      profiles: {
        get: async () => ({ id: "prof_seller" }),
        update: async (
          _id: string,
          body: { supplier: { taxId?: { code: string } } },
        ) => {
          const code = body.supplier.taxId?.code;
          if (code) {
            attempted.push({
              code,
              reusedCache: (await resolvePayer()) === cached,
            });
            throw new Error("OpenMeter 503");
          }
        },
      },
    },
  } as never);
  const { PATCH } = await import("./route");
  const response = await PATCH(
    {
      json: async () => ({ billingMode: "merchant", supplierTaxId: "DE1" }),
    } as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).billingMode, "merchant");
  assert.equal(
    (await getProfileByAccount(live.accountId))?.supplierTaxId,
    "DE1",
  );
  assert.deepEqual(attempted, [
    { code: "DE1", reusedCache: false },
    { code: "DE1", reusedCache: false },
  ]);
});

test("PATCH cannot set the tax id of an app that gets a new owner while it is read", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  const newOwnerId = await createTestUser();
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
    await deleteTestUser(newOwnerId);
  });
  const accountId = `acct_sandbox_${app.clientId}`;
  await linkAppToAccount({
    appId: app.clientId,
    ownerId: app.userId,
    accountId,
    livemode: false,
    onboardingMethod: "account_link",
  });

  const { PATCH } = await import("./route");
  const response = await PATCH(
    {
      json: async () => {
        assert.equal(await handAppToOwner({ id: app.clientId, ownerId: app.userId }, newOwnerId), true);
        return { supplierTaxId: "DE1" };
      },
    } as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /^This app moved to another developer account/);
  assert.equal((await getProfileByAccount(accountId))?.supplierTaxId, null);
});

test("PATCH answers 409 when the app gets a new owner just before it is locked", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  installSession(app, "developer");
  const newOwnerId = await createTestUser();
  t.after(async () => {
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
    await deleteTestUser(newOwnerId);
  });

  const { PATCH } = await import("./route");
  let response: Promise<Response> | undefined;
  await db.transaction(async (tx) => {
    await tx.select().from(users).where(eq(users.id, app.userId)).for("update");
    response = PATCH(
      { json: async () => ({ supplierTaxId: "DE1" }) } as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
    // Long enough to look the owner up and wait for the lock.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tx
      .update(developerApps)
      .set({ ownerId: newOwnerId })
      .where(eq(developerApps.id, app.clientId));
  });

  assert.equal((await response)?.status, 409);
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
  {
    meanwhile: "app goes to a new owner",
    change: async ({ clientId, userId }: SeededDeveloperApp, _: string, t: TestContext) => {
      const newOwnerId = await createTestUser();
      // After the app's own cleanup, which removes it first.
      t.after(() => deleteTestUser(newOwnerId));
      assert.equal(await handAppToOwner({ id: clientId, ownerId: userId }, newOwnerId), true);
    },
    status: 409,
    error: /another developer account/,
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
        ownerId: app.userId,
        accountId,
        livemode,
        onboardingMethod: "account_link",
      });
      await saveAccountFlags(app.userId, { accountId, livemode }, {
        chargesEnabled: true,
        payoutsEnabled: true,
        detailsSubmitted: true,
      });
      await saveStripeSupplier(app.userId, { accountId, livemode }, {
        supplierCountry: "US",
        supplierName: "Acme",
        supplierBusinessType: "company",
        supplierAddressLine1: null,
        supplierAddressLine2: null,
        supplierAddressCity: null,
        supplierAddressState: null,
        supplierAddressPostalCode: null,
        supplierTaxIdOnFileAtStripe: false,
      });
    }
    let happened = false;
    t.mock.method(globalThis, "fetch", async () => {
      if (!happened) {
        happened = true;
        await change(app, account("sandbox"), t);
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
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.softNegativeUsdMicros ?? null, null);
  assert.notEqual(config?.billingMode, "merchant");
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

for (const step of [
  "plane switch",
  "account creation",
  "resume",
  "refresh",
  "dashboard",
] as const) {
  test(`Stripe refuses a former owner's link during ${step}`, async (t) => {
    const app = await seedDeveloperAppWithClient({ status: "approved" });
    const nextOwner = await createTestUser();
    installSession(app, "developer");
    const savedKey = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "sk_live_onboarding_test";
    t.after(async () => {
      if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = savedKey;
      setProviderAppSessionResolverForTests(null);
      await cleanupTestApp(app);
      await deleteTestUser(nextOwner);
    });

    const accountId = `acct_${app.clientId}`;
    const existing = step !== "plane switch" && step !== "account creation";
    await upsertAppBillingConfig(app.clientId, {
      stripeLivemode: existing,
      stripeConnectedAccountId: existing ? accountId : null,
      openmeterStripeAppId: "om_stripe",
      openmeterBillingProfileId: "om_profile",
    });
    const transfer = () => handAppToOwner({ id: app.clientId, ownerId: app.userId }, nextOwner);
    let issued = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.endsWith("/v2/core/accounts")) {
        if (step === "account creation") await transfer();
      } else if (url.endsWith("_links")) {
        issued++;
        if (existing) await transfer();
        return Response.json({ url: "https://connect.stripe.com/private" });
      }
      return Response.json({ id: accountId, type: "express" });
    });
    let { POST } = await import("./connect/route");
    if (step === "dashboard") POST = (await import("./dashboard-link/route")).POST;
    if (step === "refresh") POST = (await import("./account-link/route")).POST;
    const response = await POST(
      {
        json: async () => {
          if (step === "plane switch") await transfer();
          return { stripeLivemode: true };
        },
      } as never,
      { params: Promise.resolve({ id: app.clientId }) },
    );
    assert.equal(response.status, 409);
    assert.equal((await response.json()).url, undefined);
    assert.equal(issued, existing ? 1 : 0);
    if (!existing) assert.equal(await getProfileByAccount(accountId), null);
    if (step === "plane switch") {
      assert.equal((await getAppBillingConfig(app.clientId))?.stripeLivemode, false);
    }
  });
}

test("Connect uses the app owner's profile when a platform admin starts onboarding", async (t) => {
  const app = await seedDeveloperAppWithClient({ status: "approved" });
  const admin = await createTestUser();
  installSession({ ...app, userId: admin }, "admin");
  const savedKey = process.env.STRIPE_SANDBOX_SECRET_KEY;
  process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_admin_onboarding";
  t.after(async () => {
    if (savedKey === undefined) delete process.env.STRIPE_SANDBOX_SECRET_KEY;
    else process.env.STRIPE_SANDBOX_SECRET_KEY = savedKey;
    setProviderAppSessionResolverForTests(null);
    await cleanupTestApp(app);
    await deleteTestUser(admin);
  });
  const accountId = `acct_${app.clientId}`;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: accountId, url: "https://connect.stripe.com/setup" }),
  );
  const { POST } = await import("./connect/route");
  const response = await POST(
    { json: async () => ({}) } as never,
    { params: Promise.resolve({ id: app.clientId }) },
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accountId, accountId);
  assert.equal((await getProfileByAccount(accountId))?.ownerUserId, app.userId);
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
