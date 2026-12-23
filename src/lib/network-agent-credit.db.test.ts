import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

import type { OpenMeter } from "@openmeter/sdk";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db/index";
import { appUsers, billingCustomers, platformBillingSettings } from "@/db/schema";
import {
  PLATFORM_BILLING_SETTINGS_ID,
  setPlatformOwnerStarterIncludedUsdMicros,
} from "@/lib/billing/platform-owner-starter-default";
import {
  agentExternalUserId,
  createRegisterChallenge,
  registerNetworkAgent,
  resetNetworkAgentRegisterStateForTests,
} from "@/lib/network-agent-register";
import { __setBalanceAuthorityForTests } from "@/lib/clearinghouse/authority";
import {
  MintUserSignerTokenError,
  mintSignerJwtForExternalUser,
} from "@/lib/oidc/mint-user-signer-token";
import { __testSetHostedOpenMeterClient } from "@/lib/openmeter/client";
import { resetOwnerStarterPlanCacheForTests } from "@/lib/openmeter/owner-starter-plan";
import { getSpendableAllowanceDetails } from "@/lib/openmeter/spendable-allowance";
import { resetPlanKeyCacheForTests } from "@/lib/openmeter/subscription-read";
import { __setTryAutoTopUpIfEnabledForTests } from "@/lib/stripe/auto-topup";
import { test } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  createTestUserWithCleanup,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";
import { holdSharedState } from "@/test-utils/shared-state-lock";

holdSharedState("platformBillingSettings", "networkAgentRegister");

type Cleanup = { after: (fn: () => Promise<void> | void) => void };

const PLATFORM_ALLOWANCE = "5000000";

/** An in-memory OpenMeter: customers, plans, subscriptions, and each customer's prepaid credit. */
function fakeOpenMeter() {
  const customers = new Map<string, Record<string, unknown>>();
  const plans = new Map<string, Record<string, unknown>>();
  const subscriptions: Array<{ id: string; customerId: string; status: string; planId: string }> = [];
  const prepaidUsd = new Map<string, string>();
  let next = 0;
  const id = (kind: string) => `${kind}_${(next += 1)}`;
  const planByKey = (key: string) => [...plans.values()].find((plan) => plan.key === key);
  const subscribe = (customerId: string, planId: string) => {
    const row = { id: id("sub"), customerId, status: "active", planId };
    subscriptions.push(row);
    return row;
  };
  const view = (row: (typeof subscriptions)[number]) => ({
    ...row,
    activeFrom: new Date(),
    plan: { id: row.planId, key: plans.get(row.planId)?.key },
  });
  const client = {
    customers: {
      get: async (key: string) => customers.get(key) ?? null,
      list: async (query: { key?: string } = {}) => ({
        items: [...customers.values()].filter((c) => !query.key || c.key === query.key),
      }),
      create: async (body: { key: string }) => {
        const row = { ...body, id: id("cus") };
        customers.set(body.key, row);
        return row;
      },
      update: async (_id: string, body: unknown) => body,
      listSubscriptions: async (customerId: string) => ({
        items: subscriptions.filter((s) => s.customerId === customerId).map(view),
      }),
    },
    plans: {
      list: async (query: { key?: string } = {}) => ({
        items: [...plans.values()].filter((p) => !query.key || p.key === query.key),
      }),
      get: async (idOrKey: string) => plans.get(idOrKey) ?? planByKey(idOrKey) ?? null,
      create: async (body: Record<string, unknown>) => {
        const row = { ...body, id: id("plan"), status: "draft" };
        plans.set(row.id, row);
        return row;
      },
      publish: async (planId: string) => Object.assign(plans.get(planId)!, { status: "active" }),
    },
    subscriptions: {
      create: async (body: { customerId: string; plan: { key?: string; id?: string } }) =>
        view(subscribe(body.customerId, (body.plan.id ?? planByKey(body.plan.key!)?.id) as string)),
      get: async (subscriptionId: string) => {
        const row = subscriptions.find((s) => s.id === subscriptionId);
        return row ? view(row) : null;
      },
    },
    meters: { query: async () => ({ data: [] }) },
  } as unknown as OpenMeter;

  /** The Konnect admin calls that go around the SDK. */
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^.*\/v3\/openmeter/, "");
    if (path === "/meters") {
      return Response.json(
        method === "GET" ? { data: [{ id: "meter_1", key: "network_fee_usd_micros" }] } : { id: "meter_x" },
      );
    }
    if (path === "/features") {
      return Response.json({ data: [{ id: "feat_1", key: "network_spend", meter: { id: "meter_1" } }] });
    }
    const balance = /^\/customers\/([^/]+)\/credits\/balance$/.exec(path);
    if (balance) {
      return Response.json({
        balances: [{ currency: "USD", live: prepaidUsd.get(balance[1]!) ?? "0", settled: "0", pending: "0" }],
      });
    }
    const change = /^\/subscriptions\/([^/]+)\/change$/.exec(path);
    if (change) {
      const body = JSON.parse(String(init?.body)) as { plan: { id: string } };
      const row = subscriptions.find((s) => s.id === change[1])!;
      row.planId = body.plan.id;
      return Response.json({ current: { id: row.id }, next: { id: row.id } });
    }
    if (path.endsWith("/billing")) return Response.json({ billing_profile: { id: "profile_1" } });
    if (path.endsWith("/credits/grants")) return Response.json({ data: [] });
    throw new Error(`fake OpenMeter: unexpected ${method} ${path}`);
  };

  return {
    client,
    fetch,
    customerId: (key: string) => customers.get(key)?.id as string,
    planKeysOf: (key: string) =>
      subscriptions
        .filter((s) => s.customerId === customers.get(key)?.id)
        .map((s) => plans.get(s.planId)?.key as string),
    subscribeTo(key: string, plan: Record<string, unknown>) {
      const planId = id("plan");
      plans.set(planId, { ...plan, id: planId, status: "active" });
      const customerId = id("cus");
      customers.set(key, { id: customerId, key, usageAttribution: { subjectKeys: [key, `owner:${key}`] } });
      subscribe(customerId, planId);
    },
    setPrepaidUsd: (key: string, usd: string) => prepaidUsd.set(customers.get(key)?.id as string, usd),
  };
}

function withFakeOpenMeter(t: Cleanup) {
  const om = fakeOpenMeter();
  const env: Record<string, string> = {
    OPENMETER_TEST_LIVE: "1",
    OPENMETER_ROUTE_MODE: "hosted",
    OPENMETER_URL: "https://us.api.konghq.com/v3/openmeter",
    OPENMETER_API_KEY: "om_test_key",
    OPENMETER_FREE_BILLING_PROFILE_ID: "profile_1",
  };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const realFetch = globalThis.fetch;
  Object.assign(process.env, env);
  globalThis.fetch = om.fetch as typeof fetch;
  __testSetHostedOpenMeterClient(om.client);
  __setBalanceAuthorityForTests(async () => "openmeter");
  __setTryAutoTopUpIfEnabledForTests(async () => ({ status: "skipped", reason: "test" }));
  resetOwnerStarterPlanCacheForTests();
  resetPlanKeyCacheForTests();
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    globalThis.fetch = realFetch;
    __testSetHostedOpenMeterClient(null);
    __setBalanceAuthorityForTests(null);
    __setTryAutoTopUpIfEnabledForTests(null);
    resetOwnerStarterPlanCacheForTests();
    resetPlanKeyCacheForTests();
  });
  return om;
}

/** A platform default app whose Starter includes $5, restored afterwards. */
async function withStarterAllowance(t: Cleanup, run: (clientId: string) => Promise<void>) {
  await resetNetworkAgentRegisterStateForTests();
  const app = await seedDeveloperAppWithClient({ name: `Default ${randomUUID().slice(0, 8)}` });
  t.after(async () => {
    await db.delete(billingCustomers).where(eq(billingCustomers.clientId, app.clientId));
    await cleanupTestApp(app);
  });
  await withTemporaryPlatformDefault(app.clientId, async () => {
    const [settings] = await db
      .select()
      .from(platformBillingSettings)
      .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
    await setPlatformOwnerStarterIncludedUsdMicros({
      ownerStarterIncludedUsdMicros: PLATFORM_ALLOWANCE,
      updatedBy: "",
    });
    try {
      await run(app.clientId);
    } finally {
      await db.delete(platformBillingSettings).where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
      if (settings) await db.insert(platformBillingSettings).values(settings);
    }
  });
}

async function registerAgent(t: Cleanup, clientIp: string): Promise<string> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = Buffer.from((publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url").toString("hex");
  const externalUserId = agentExternalUserId(publicKeyHex);
  t.after(async () => {
    await db.execute(sql`DELETE FROM api_keys WHERE app_user_id IN (SELECT id FROM app_users WHERE external_user_id = ${externalUserId})`);
    await db.delete(appUsers).where(eq(appUsers.externalUserId, externalUserId));
  });
  const challenge = await createRegisterChallenge({ publicKey: publicKeyHex, clientIp });
  const result = await registerNetworkAgent({
    publicKey: publicKeyHex,
    challengeId: challenge.challengeId,
    signature: sign(null, Buffer.from(challenge.nonce, "utf8"), privateKey).toString("hex"),
    clientIp,
  });
  assert.ok(result.apiKey, "a key is still issued");
  return externalUserId;
}

const mint = (clientId: string, externalUserId: string) =>
  mintSignerJwtForExternalUser({ publicClientId: clientId, developerAppId: clientId, externalUserId });

function isUnfunded(err: unknown): boolean {
  assert.ok(err instanceof MintUserSignerTokenError, String(err));
  assert.equal(err.status, 402);
  assert.equal(err.code, "trial_credits_exhausted");
  assert.equal(err.reason, "agent_not_funded");
  assert.match(err.message, /prepaid credit/);
  return true;
}

test("agents registered from many addresses have no spendable credit, and minting answers 402", async (t) => {
  const om = withFakeOpenMeter(t);
  await withStarterAllowance(t, async (clientId) => {
    for (let i = 1; i <= 5; i += 1) {
      const agent = await registerAgent(t, `10.1.0.${i}`);
      assert.equal(om.customerId(agent), undefined, "registering makes no billing customer");

      await assert.rejects(mint(clientId, agent), isUnfunded);
      const allowance = await getSpendableAllowanceDetails({ clientId, externalUserId: agent });
      assert.equal(allowance?.spendableUsdMicros, "0");
      assert.equal(allowance?.grantedUsdMicros, "0");
    }
  });
});

test("an agent with prepaid credit spends exactly that", async (t) => {
  const om = withFakeOpenMeter(t);
  await withStarterAllowance(t, async (clientId) => {
    const agent = await registerAgent(t, "10.1.1.1");
    await assert.rejects(mint(clientId, agent), isUnfunded);
    om.setPrepaidUsd(agent, "2");
    const minted = await mint(clientId, agent);
    assert.ok(minted.access_token);
    assert.equal(minted.balanceUsdMicros, "2000000");
  });
});

test("an agent already on a Starter with an allowance spends none of it and is moved off it", async (t) => {
  const om = withFakeOpenMeter(t);
  await withStarterAllowance(t, async (clientId) => {
    const agent = await registerAgent(t, "10.1.2.1");
    om.subscribeTo(agent, {
      key: "pymthouse_owner_starter",
      phases: [{ rateCards: [{ key: "network_spend", discounts: { usage: 5_000_000 } }] }],
    });
    const before = await getSpendableAllowanceDetails({ clientId, externalUserId: agent });
    assert.equal(before?.spendableUsdMicros, "0", "not spendable even before the move");

    await assert.rejects(mint(clientId, agent), isUnfunded);
    assert.deepEqual(om.planKeysOf(agent), ["pymthouse_owner_starter_0"]);
  });
});

test("a signed-in account keeps the platform's included allowance", async (t) => {
  withFakeOpenMeter(t);
  await withStarterAllowance(t, async (clientId) => {
    const userId = await createTestUserWithCleanup(t as Parameters<typeof createTestUserWithCleanup>[0]);
    t.after(async () => {
      await db.delete(appUsers).where(eq(appUsers.externalUserId, userId));
    });
    const minted = await mint(clientId, userId);
    assert.equal(minted.balanceUsdMicros, PLATFORM_ALLOWANCE);
  });
});
