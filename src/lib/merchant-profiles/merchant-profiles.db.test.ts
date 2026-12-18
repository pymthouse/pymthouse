import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { db } from "@/db/index";
import { appUserStripeCustomers } from "@/db/schema";
import { findOrCreateAppEndUser } from "@/lib/billing/end-users";
import {
  appUserRetailCustomerKey,
  resetBillingIdentityCache,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import {
  getAppBillingConfig,
  upsertAppBillingConfig,
} from "@/lib/openmeter/billing-profiles";
import {
  buildOpenMeterCustomerKey,
  buildSandboxEndUserCustomerKey,
} from "@/lib/openmeter/customer-key";
import { applyConnectedAccountWebhookUpdate } from "@/lib/merchant-profiles/account-flags";
import {
  disconnectActiveMerchantAccount,
  linkAppToAccount,
} from "@/lib/merchant-profiles/app-link";
import {
  ensureMerchantOwnedStripeCustomer,
  getAppUserStripeCustomer,
  listAppUserStripeAccounts,
  upsertAppUserStripeCustomer,
  __setAfterCustomerRowReadForTests,
  __setAfterEligibilityReadForTests,
} from "@/lib/merchant-profiles/customers";
import {
  getAppMerchantAccount,
  getMerchantConnectPlane,
} from "@/lib/merchant-profiles/account";
import { startMerchantConnect } from "@/lib/merchant-profiles/onboarding";
import { switchMerchantConnectPlane } from "@/lib/merchant-profiles/plane-switch";
import { getAppOwnerId } from "@/lib/merchant-profiles/owner-profiles";
import { saveAccountFlags } from "@/lib/merchant-profiles/profile-updates";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";

const READY = {
  chargesEnabled: true,
  payoutsEnabled: true,
  detailsSubmitted: true,
};

test("upsertAppUserStripeCustomer persists the canonical sandbox sbx_eu_ key, not a compound key", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeMap ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, { billingMode: "merchant" });
  resetBillingIdentityCache();

  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  const { id: endUserRowId } = await findOrCreateAppEndUser(
    app.clientId,
    externalUserId,
  );
  const canonicalKey = buildSandboxEndUserCustomerKey(endUserRowId);
  const legacyKey = buildOpenMeterCustomerKey(app.clientId, externalUserId);

  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_test_canonical",
    stripeCustomerId: "cus_test_canonical",
    openmeterCustomerId: "01LEGACYCUSTOMERID0000000001",
    openmeterCustomerKey: legacyKey,
  });

  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, app.clientId),
        eq(appUserStripeCustomers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  assert.equal(rows[0]?.openmeterCustomerKey, canonicalKey);
  assert.equal(rows[0]?.openmeterCustomerId, null);
  assert.notEqual(rows[0]?.openmeterCustomerKey, legacyKey);
  assert.notEqual(canonicalKey, externalUserId);

  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_test_canonical",
    stripeCustomerId: "cus_test_canonical",
    openmeterCustomerId: "01CANONICALCUSTOMERID00000001",
    openmeterCustomerKey: canonicalKey,
  });
  const repaired = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, app.clientId),
        eq(appUserStripeCustomers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  assert.equal(repaired[0]?.openmeterCustomerKey, canonicalKey);
  assert.equal(repaired[0]?.openmeterCustomerId, "01CANONICALCUSTOMERID00000001");
});

test("ensureMerchantOwnedStripeCustomer repairs a legacy compound key on an existing mapping", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeRepair ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, { billingMode: "merchant" });
  resetBillingIdentityCache();

  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: app.clientId,
    externalUserId,
  });
  const legacyKey = identity.legacyCompoundCustomerKey;
  assert.ok(legacyKey);

  await db.insert(appUserStripeCustomers).values({
    id: randomUUID(),
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_test_repair",
    stripeCustomerId: "cus_test_repair",
    openmeterCustomerId: "01LEGACYCUSTOMERID0000000002",
    openmeterCustomerKey: legacyKey,
  });

  const stripeCustomerId = await ensureMerchantOwnedStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    accountId: "acct_test_repair",
    openmeterCustomerId: "01LEGACYCUSTOMERID0000000002",
    openmeterCustomerKey: legacyKey,
  });

  assert.equal(stripeCustomerId, "cus_test_repair");
  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, app.clientId),
        eq(appUserStripeCustomers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  assert.equal(rows[0]?.openmeterCustomerKey, identity.customerKey);
  assert.equal(rows[0]?.openmeterCustomerId, null);
  assert.equal(rows[0]?.stripeCustomerId, "cus_test_repair");
});

test("ensureMerchantOwnedStripeCustomer stamps retail eu_ key under owner_rollup connectPaymentsOnly", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeRetail ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, {
    billingMode: "owner_rollup",
    connectPaymentsOnly: true,
  });
  resetBillingIdentityCache();

  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: app.clientId,
    externalUserId,
  });
  const retailKey = appUserRetailCustomerKey(identity);
  assert.notEqual(retailKey, identity.customerKey);

  await db.insert(appUserStripeCustomers).values({
    id: randomUUID(),
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_test_retail",
    stripeCustomerId: "cus_test_retail",
    openmeterCustomerId: "01OWNERCUSTOMERID00000000001",
    openmeterCustomerKey: identity.customerKey,
  });

  const stripeCustomerId = await ensureMerchantOwnedStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    accountId: "acct_test_retail",
    openmeterCustomerId: "01OWNERCUSTOMERID00000000001",
    openmeterCustomerKey: identity.customerKey,
  });

  assert.equal(stripeCustomerId, "cus_test_retail");
  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, app.clientId),
        eq(appUserStripeCustomers.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  assert.equal(rows[0]?.openmeterCustomerKey, retailKey);
  assert.equal(rows[0]?.openmeterCustomerId, null);
});

test("applyConnectedAccountWebhookUpdate ignores livemode mismatch", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeLiveMismatch ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeConnectedAccountId: "acct_livemode_mismatch",
    stripeLivemode: true,
    stripeChargesEnabled: false,
  });

  const result = await applyConnectedAccountWebhookUpdate({
    accountId: "acct_livemode_mismatch",
    chargesEnabled: true,
    payoutsEnabled: true,
    detailsSubmitted: true,
    expectedLivemode: false,
  });
  assert.equal(result.updated, false);
  assert.deepEqual(result.clientIds, []);
  assert.equal(result.ignored, "livemode_mismatch");

  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeChargesEnabled, false);
});

test("stale Connect flag persist after plane switch does not corrupt active acct_", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeFlagRace ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const previousLive = process.env.STRIPE_SECRET_KEY;
  const previousSandbox = process.env.STRIPE_SANDBOX_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_flag_race";
  process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_unit_flag_race";
  t.after(() => {
    if (previousLive === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousLive;
    if (previousSandbox === undefined) {
      delete process.env.STRIPE_SANDBOX_SECRET_KEY;
    } else {
      process.env.STRIPE_SANDBOX_SECRET_KEY = previousSandbox;
    }
  });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/v1/accounts/acct_race_live")) {
      return jsonResponse({
        id: "acct_race_live",
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
      });
    }
    if (url.includes("/v1/accounts/acct_race_sandbox")) {
      return jsonResponse({
        id: "acct_race_sandbox",
        charges_enabled: true,
        payouts_enabled: false,
        details_submitted: true,
      });
    }
    return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
  });

  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_race_live",
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    connectedAt: "2026-01-01T00:00:00.000Z",
  });

  // Park live by switching to empty sandbox, then put sandbox on active and
  // switch back to live so both planes have parked rows. Finally land on sandbox.
  await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: false,
  });
  await upsertAppBillingConfig(app.clientId, {
    stripeConnectedAccountId: "acct_race_sandbox",
    stripeLivemode: false,
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: false,
    stripeDetailsSubmitted: true,
    connectedAt: "2026-02-01T00:00:00.000Z",
  });
  await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: true,
  });
  await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: false,
  });

  const activeBefore = await getAppBillingConfig(app.clientId);
  assert.equal(activeBefore?.stripeLivemode, false);
  assert.equal(activeBefore?.stripeConnectedAccountId, "acct_race_sandbox");

  // Flag refresh that started on live before the switch finishes afterward.
  await saveAccountFlags(
    await getAppOwnerId(app.clientId),
    { accountId: "acct_race_live", livemode: true },
    READY,
  );

  const activeAfter = await getAppBillingConfig(app.clientId);
  assert.equal(activeAfter?.stripeLivemode, false);
  assert.equal(
    activeAfter?.stripeConnectedAccountId,
    "acct_race_sandbox",
    "stale live persist must not stamp acct_live onto the sandbox active plane",
  );

  const parkedLive = await getMerchantConnectPlane(app.clientId, true);
  assert.equal(parkedLive?.stripeConnectedAccountId, "acct_race_live");
  assert.equal(parkedLive?.stripeChargesEnabled, true);
  assert.equal(parkedLive?.stripeDetailsSubmitted, true);
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("startMerchantConnect uses live Stripe when stripeLivemode true is requested", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeLiveOnboard ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const previousLive = process.env.STRIPE_SECRET_KEY;
  const previousSandbox = process.env.STRIPE_SANDBOX_SECRET_KEY;
  const previousNextAuth = process.env.NEXTAUTH_URL;
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_connect";
  process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_sandbox_connect";
  process.env.NEXTAUTH_URL = "https://builder.example";
  t.after(() => {
    if (previousLive === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousLive;
    if (previousSandbox === undefined) {
      delete process.env.STRIPE_SANDBOX_SECRET_KEY;
    } else {
      process.env.STRIPE_SANDBOX_SECRET_KEY = previousSandbox;
    }
    if (previousNextAuth === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = previousNextAuth;
  });

  const auths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization");
    if (auth) auths.push(auth);
    const url = String(input);
    if (url.includes("/v2/core/accounts")) {
      return jsonResponse({ error: { message: "v2 unavailable" } }, 400);
    }
    if (url.includes("/v1/account_links")) {
      return jsonResponse({ url: "https://connect.stripe.com/setup/e/live" });
    }
    if (url.includes("/v1/accounts")) {
      if (init?.method === "POST") {
        return jsonResponse({ id: "acct_live_onboard" });
      }
      return jsonResponse({
        id: "acct_live_onboard",
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
      });
    }
    return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
  });

  const result = await startMerchantConnect({
    app: { id: app.clientId, ownerId: app.userId },
    stripeLivemode: true,
  });
  assert.equal(result.accountId, "acct_live_onboard");
  assert.equal(result.method, "account_link");
  assert.ok(auths.every((auth) => auth === "Bearer sk_live_unit_connect"));
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeLivemode, true);
  assert.equal(config?.stripeConnectedAccountId, "acct_live_onboard");
});

test("startMerchantConnect defaults first Connect to sandbox without stripeLivemode", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeSbxOnboard ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const previousLive = process.env.STRIPE_SECRET_KEY;
  const previousSandbox = process.env.STRIPE_SANDBOX_SECRET_KEY;
  const previousNextAuth = process.env.NEXTAUTH_URL;
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_connect";
  process.env.STRIPE_SANDBOX_SECRET_KEY = "sk_test_sandbox_connect";
  process.env.NEXTAUTH_URL = "https://builder.example";
  t.after(() => {
    if (previousLive === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousLive;
    if (previousSandbox === undefined) {
      delete process.env.STRIPE_SANDBOX_SECRET_KEY;
    } else {
      process.env.STRIPE_SANDBOX_SECRET_KEY = previousSandbox;
    }
    if (previousNextAuth === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = previousNextAuth;
  });

  const auths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization");
    if (auth) auths.push(auth);
    const url = String(input);
    if (url.includes("/v2/core/accounts")) {
      return jsonResponse({ error: { message: "v2 unavailable" } }, 400);
    }
    if (url.includes("/v1/account_links")) {
      return jsonResponse({ url: "https://connect.stripe.com/setup/e/sbx" });
    }
    if (url.includes("/v1/accounts")) {
      if (init?.method === "POST") {
        return jsonResponse({ id: "acct_sandbox_onboard" });
      }
      return jsonResponse({
        id: "acct_sandbox_onboard",
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
      });
    }
    return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
  });

  const result = await startMerchantConnect({
    app: { id: app.clientId, ownerId: app.userId },
  });
  assert.equal(result.accountId, "acct_sandbox_onboard");
  assert.ok(auths.every((auth) => auth === "Bearer sk_test_sandbox_connect"));
  const config = await getAppBillingConfig(app.clientId);
  assert.equal(config?.stripeLivemode, false);
});

test("switchMerchantConnectPlane parks each plane and restores it on the way back", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripePlaneSwap ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const previousLive = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_plane_swap";
  t.after(() => {
    if (previousLive === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousLive;
  });
  // The restore path re-reads the account from Stripe; keep it off the network.
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/v1/accounts/acct_swap_live")) {
      return jsonResponse({
        id: "acct_swap_live",
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
      });
    }
    return jsonResponse({ error: { message: `unexpected ${url}` } }, 500);
  });

  await upsertAppBillingConfig(app.clientId, {
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_swap_live",
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    connectedAt: "2026-01-01T00:00:00.000Z",
  });

  // Live → sandbox. Sandbox was never onboarded, so the active plane clears.
  const toSandbox = await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: false,
  });
  assert.deepEqual(toSandbox, {
    changed: true,
    livemode: false,
    accountId: null,
    ready: false,
  });
  const sandboxConfig = await getAppBillingConfig(app.clientId);
  assert.equal(sandboxConfig?.stripeLivemode, false);
  assert.equal(sandboxConfig?.stripeConnectedAccountId, null);
  assert.equal(sandboxConfig?.stripeChargesEnabled, false);

  // The live plane is parked, not discarded.
  const parkedLive = await getMerchantConnectPlane(app.clientId, true);
  assert.equal(parkedLive?.stripeConnectedAccountId, "acct_swap_live");
  assert.equal(parkedLive?.stripeChargesEnabled, true);
  assert.equal(parkedLive?.connectedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(await getMerchantConnectPlane(app.clientId, false), null);

  // Sandbox → live restores the parked account without re-onboarding, and
  // re-reads its capabilities from Stripe rather than trusting parked flags.
  const backToLive = await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: true,
  });
  assert.equal(backToLive.changed, true);
  assert.equal(backToLive.accountId, "acct_swap_live");
  assert.equal(backToLive.ready, true);
  const liveConfig = await getAppBillingConfig(app.clientId);
  assert.equal(liveConfig?.stripeLivemode, true);
  assert.equal(liveConfig?.stripeConnectedAccountId, "acct_swap_live");
  assert.equal(liveConfig?.stripeChargesEnabled, true);
  assert.equal(liveConfig?.connectedAt, "2026-01-01T00:00:00.000Z");

  // Re-selecting the active plane is a no-op, not a re-onboard.
  const again = await switchMerchantConnectPlane({
    clientId: app.clientId,
    livemode: true,
  });
  assert.equal(again.changed, false);
  assert.equal(again.accountId, "acct_swap_live");
});

test("parked Connect plane still matches in-flight settlement webhooks", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripeParkedSettle ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const {
    appActiveLivemodeMatchesWebhookPlane,
    appLivemodeMatchesWebhookPlane,
    resolveMerchantConnectAccountPlane,
  } = await import("@/lib/merchant-profiles/account");
  const {
    merchantActiveConnectedAccountMatches,
    merchantTopUpAccountMatches,
  } = await import("@/lib/stripe/topup-ownership");
  const { db: database } = await import("@/db/index");
  const { appStripeConnectAccounts } = await import("@/db/schema");

  // Active plane is live.
  await upsertAppBillingConfig(app.clientId, {
    billingMode: "merchant",
    stripeLivemode: true,
    stripeConnectedAccountId: "acct_park_live",
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    connectedAt: "2026-01-03T00:00:00.000Z",
  });
  // Sandbox plane exists only as a parked row (left behind by a prior switch).
  await database.insert(appStripeConnectAccounts).values({
    id: randomUUID(),
    clientId: app.clientId,
    livemode: false,
    stripeConnectedAccountId: "acct_park_sandbox",
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    connectedAt: "2026-01-02T00:00:00.000Z",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  assert.equal(
    (await getAppBillingConfig(app.clientId))?.stripeConnectedAccountId,
    "acct_park_live",
  );
  assert.equal(
    (await resolveMerchantConnectAccountPlane(app.clientId, "acct_park_sandbox"))
      ?.livemode,
    false,
  );
  assert.equal(
    await merchantTopUpAccountMatches(app.clientId, "acct_park_sandbox"),
    true,
  );
  assert.equal(await appLivemodeMatchesWebhookPlane(app.clientId, false), true);
  assert.equal(
    await merchantTopUpAccountMatches(app.clientId, "acct_unknown"),
    false,
  );

  // Active live account still matches; live livemode still matches.
  assert.equal(
    await merchantTopUpAccountMatches(app.clientId, "acct_park_live"),
    true,
  );
  assert.equal(await appLivemodeMatchesWebhookPlane(app.clientId, true), true);

  // Payment-method restore stays on the active plane. A parked pm_ must not
  // match, or restore would promote it onto the live Connect customer.
  assert.equal(
    await merchantActiveConnectedAccountMatches(app.clientId, "acct_park_sandbox"),
    false,
  );
  assert.equal(
    await appActiveLivemodeMatchesWebhookPlane(app.clientId, false),
    false,
  );
  assert.equal(
    await merchantActiveConnectedAccountMatches(app.clientId, "acct_park_live"),
    true,
  );
  assert.equal(
    await appActiveLivemodeMatchesWebhookPlane(app.clientId, true),
    true,
  );
});

test("an app user keeps a separate Stripe customer per plane", async (t) => {
  const app = await seedDeveloperAppWithClient({
    name: `StripePlaneCustomer ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });

  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_plane_live",
    stripeCustomerId: "cus_live_side",
  });
  await upsertAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_plane_sandbox",
    stripeCustomerId: "cus_sandbox_side",
  });

  const rows = await db
    .select()
    .from(appUserStripeCustomers)
    .where(
      and(
        eq(appUserStripeCustomers.clientId, app.clientId),
        eq(appUserStripeCustomers.externalUserId, externalUserId),
      ),
    );
  assert.equal(rows.length, 2, "both planes' customers coexist");

  // Each lookup resolves its own plane rather than whichever row came first.
  const live = await getAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_plane_live",
  });
  assert.equal(live?.stripeCustomerId, "cus_live_side");
  const sandbox = await getAppUserStripeCustomer({
    clientId: app.clientId,
    externalUserId,
    stripeConnectedAccountId: "acct_plane_sandbox",
  });
  assert.equal(sandbox?.stripeCustomerId, "cus_sandbox_side");
  assert.equal(
    await getAppUserStripeCustomer({
      clientId: app.clientId,
      externalUserId,
      stripeConnectedAccountId: "acct_never_used",
    }),
    null,
  );
});

async function seedMerchantApp(
  t: Parameters<Parameters<typeof test>[1]>[0],
  label: string,
): Promise<{ clientId: string; accountId: (plane: string) => string }> {
  const app = await seedDeveloperAppWithClient({
    name: `${label} ${randomUUID().slice(0, 8)}`,
  });
  t.after(async () => {
    await cleanupTestApp(app);
  });
  const suffix = randomUUID().slice(0, 8);
  return {
    clientId: app.clientId,
    accountId: (plane) => `acct_test_${plane}_${suffix}`,
  };
}

test("getAppMerchantAccount returns each plane its own account", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "MerchantAccount");
  assert.equal(await getAppMerchantAccount(clientId), null);

  await upsertAppBillingConfig(clientId, {
    stripeLivemode: false,
    stripeConnectedAccountId: ` ${accountId("sandbox")} `,
    stripeOnboardingMethod: "account_link",
    stripeChargesEnabled: true,
    stripeDetailsSubmitted: true,
  });

  const active = await getAppMerchantAccount(clientId);
  assert.deepEqual(active, {
    accountId: accountId("sandbox"),
    livemode: false,
    onboardingMethod: "account_link",
    chargesEnabled: true,
    payoutsEnabled: false,
    detailsSubmitted: true,
    connectedAt: null,
  });
  assert.deepEqual(await getAppMerchantAccount(clientId, false), active);
  // The live plane has no account: never answer with the sandbox one.
  assert.equal(await getAppMerchantAccount(clientId, true), null);

  await switchMerchantConnectPlane({ clientId, livemode: true });
  assert.equal(await getAppMerchantAccount(clientId), null);
  const parked = await getAppMerchantAccount(clientId, false);
  assert.equal(parked?.accountId, accountId("sandbox"));
  assert.equal(parked?.livemode, false);
});

test("getAppMerchantAccount treats a blank account id as no account", async (t) => {
  const { clientId } = await seedMerchantApp(t, "BlankAccount");
  await upsertAppBillingConfig(clientId, {
    stripeConnectedAccountId: "  ",
    stripeChargesEnabled: true,
    stripeDetailsSubmitted: true,
  });
  assert.equal(await getAppMerchantAccount(clientId), null);
});

test("disconnectActiveMerchantAccount keeps the other plane's account", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "Disconnect");
  await upsertAppBillingConfig(clientId, {
    stripeLivemode: false,
    stripeConnectedAccountId: accountId("sandbox"),
  });
  await switchMerchantConnectPlane({ clientId, livemode: true });
  await upsertAppBillingConfig(clientId, {
    stripeConnectedAccountId: accountId("live"),
  });
  const ownerId = await getAppOwnerId(clientId);
  const liveRefresh = () =>
    saveAccountFlags(
      ownerId,
      { accountId: accountId("live"), livemode: true },
      READY,
    );
  await liveRefresh();
  assert.ok(await getMerchantConnectPlane(clientId, true));

  await disconnectActiveMerchantAccount(clientId);
  // A status refresh that started before the disconnect finishes after it.
  await liveRefresh();

  assert.equal(await getAppMerchantAccount(clientId), null);
  assert.equal(await getMerchantConnectPlane(clientId, true), null);
  assert.equal(
    (await getAppMerchantAccount(clientId, false))?.accountId,
    accountId("sandbox"),
  );
});

test("a plane switch to an unused plane between the customer rows and the account read retries instead of marking every row former", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "PlaneRace");
  const ownerId = await getAppOwnerId(clientId);

  // Live is the app's only linked, configured plane. The sandbox plane stays
  // unused: no link and no account, only the user's customer row there, the way
  // an account dropped before merchant profiles leaves one behind.
  await linkAppToAccount({
    appId: clientId,
    ownerId,
    accountId: accountId("live"),
    livemode: true,
    onboardingMethod: "account_link",
  });
  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("live"),
    stripeCustomerId: "cus_live_race",
  });
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("sandbox"),
    stripeCustomerId: "cus_sandbox_race",
  });

  // Baseline on the live plane: both rows, the live one current.
  const baseline = await listAppUserStripeAccounts({
    clientId,
    externalUserId,
  });
  assert.equal(baseline.length, 2);
  assert.equal(
    baseline.find((account) => account.stripeCustomerId === "cus_live_race")
      ?.current,
    true,
  );

  // Land a switch to the unused sandbox between the customer-row read and the
  // account read. getAppMerchantAccount then answers null — the sandbox plane
  // has no account of the app's — exactly the case the old comparison skipped,
  // because null looked like "no account" instead of "the plane moved".
  let switched = false;
  __setAfterCustomerRowReadForTests(async () => {
    if (switched) {
      return;
    }
    switched = true;
    await upsertAppBillingConfig(clientId, { stripeLivemode: false });
  });
  t.after(() => __setAfterCustomerRowReadForTests(null));

  try {
    const accounts = await listAppUserStripeAccounts({
      clientId,
      externalUserId,
    });
    assert.equal(switched, true, "the seam ran between the two reads");
    // The retry re-read on the sandbox plane: the live rows leave the result
    // instead of staying as former rows whose failures get swallowed, and the
    // legacy sandbox row remains on the new plane.
    assert.deepEqual(
      accounts.map((account) => account.stripeCustomerId),
      ["cus_sandbox_race"],
    );
    assert.equal(accounts[0].livemode, false);
    assert.equal(accounts[0].current, false);
  } finally {
    // Restore the live plane so cleanup sees the state it expects.
    await upsertAppBillingConfig(clientId, { stripeLivemode: true });
  }
});

test("a plane switch that reverts before the comparison retries instead of marking every row former", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "PlaneABA");
  const ownerId = await getAppOwnerId(clientId);

  await linkAppToAccount({
    appId: clientId,
    ownerId,
    accountId: accountId("live"),
    livemode: true,
    onboardingMethod: "account_link",
  });
  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("live"),
    stripeCustomerId: "cus_live_aba",
  });
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("sandbox"),
    stripeCustomerId: "cus_sandbox_aba",
  });

  // Rows read on live; the eligibility lookup then observes the sandbox plane
  // (unused, so no account), and live is restored before the comparison. A
  // comparison against a fresh read would see live again, match the rows, and
  // mark every live row former. The comparison must use the plane the
  // eligibility lookup itself captured.
  let eligibilitySawSandbox = false;
  let firstAttempt = true;
  __setAfterCustomerRowReadForTests(async () => {
    if (!firstAttempt) {
      return;
    }
    await upsertAppBillingConfig(clientId, { stripeLivemode: false });
  });
  __setAfterEligibilityReadForTests(async () => {
    if (!firstAttempt) {
      return;
    }
    firstAttempt = false;
    eligibilitySawSandbox = true;
    await upsertAppBillingConfig(clientId, { stripeLivemode: true });
  });
  t.after(() => {
    __setAfterCustomerRowReadForTests(null);
    __setAfterEligibilityReadForTests(null);
  });

  try {
    const accounts = await listAppUserStripeAccounts({
      clientId,
      externalUserId,
    });
    assert.equal(
      eligibilitySawSandbox,
      true,
      "the eligibility lookup observed the sandbox plane",
    );
    // The first attempt saw the sandbox plane and retried; the retry settled
    // on live with the live row current, not every row former.
    const live = accounts.find(
      (account) => account.stripeCustomerId === "cus_live_aba",
    );
    assert.equal(live?.current, true);
    assert.equal(live?.livemode, true);
  } finally {
    __setAfterCustomerRowReadForTests(null);
    __setAfterEligibilityReadForTests(null);
    await upsertAppBillingConfig(clientId, { stripeLivemode: true });
  }
});

test("a switch to a plane with no eligible account still retries instead of marking every row former", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "PlaneNullEligibility");
  const ownerId = await getAppOwnerId(clientId);

  await linkAppToAccount({
    appId: clientId,
    ownerId,
    accountId: accountId("live"),
    livemode: true,
    onboardingMethod: "account_link",
  });
  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("live"),
    stripeCustomerId: "cus_live_null_elig",
  });

  // Rows read on live; the eligibility read then observes the sandbox plane,
  // which has no account of the app's — so getAppMerchantAccount answers null
  // even though its plane differs. The old comparison skipped the retry on
  // null, marked the live row former, and a current-account failure was
  // swallowed as a former one.
  let switched = false;
  __setAfterCustomerRowReadForTests(async () => {
    if (switched) {
      return;
    }
    switched = true;
    await upsertAppBillingConfig(clientId, { stripeLivemode: false });
  });
  t.after(() => __setAfterCustomerRowReadForTests(null));

  try {
    const accounts = await listAppUserStripeAccounts({
      clientId,
      externalUserId,
    });
    assert.equal(switched, true, "the seam ran between the two reads");
    // The retry re-read on the sandbox plane: the live row leaves the result
    // instead of staying as a former row, and no row is marked current.
    assert.deepEqual(
      accounts.map((account) => account.stripeCustomerId),
      [],
    );
  } finally {
    await upsertAppBillingConfig(clientId, { stripeLivemode: true });
  }
});

test("a stable no-account plane reads once and reports no current row", async (t) => {
  const { clientId, accountId } = await seedMerchantApp(t, "PlaneStableNullEligibility");
  const ownerId = await getAppOwnerId(clientId);

  await linkAppToAccount({
    appId: clientId,
    ownerId,
    accountId: accountId("live"),
    livemode: true,
    onboardingMethod: "account_link",
  });
  const externalUserId = `eu_${randomUUID().replaceAll("-", "")}`;
  await upsertAppUserStripeCustomer({
    clientId,
    externalUserId,
    stripeConnectedAccountId: accountId("live"),
    stripeCustomerId: "cus_live_stable_null_elig",
  });

  // A switch committed before the listing: the eligibility read returns null
  // because the sandbox plane has no account of the app's, and the state is
  // stable. The query itself already drops rows from other planes (the join
  // filters on the configured livemode), so the result is empty — one clean
  // read, no retry, no error from the bounded retry, and no former row whose
  // failures the history read would swallow.
  await upsertAppBillingConfig(clientId, { stripeLivemode: false });
  let readCount = 0;
  __setAfterCustomerRowReadForTests(async () => {
    readCount += 1;
  });
  t.after(() => __setAfterCustomerRowReadForTests(null));

  const accounts = await listAppUserStripeAccounts({
    clientId,
    externalUserId,
  });
  assert.equal(readCount, 1, "a stable no-account plane must not retry");
  assert.deepEqual(accounts, []);
});
