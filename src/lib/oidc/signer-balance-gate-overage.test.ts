import assert from "node:assert/strict";
import test from "node:test";
import type { UsageIdentity } from "@pymthouse/clearinghouse-identity-webhook/protocol";
import { WebhookError } from "@pymthouse/clearinghouse-identity-webhook/protocol";

import {
  __resetSignerBalanceCachesForTests,
  buildSignerBalanceCheck,
  seedSignerOverageEligibility,
  seedSignerSpendableBalance,
} from "@/lib/oidc/signer-balance-gate";
import { __setBalanceAuthorityForTests } from "@/lib/clearinghouse/authority";
import { __setTryAutoTopUpIfEnabledForTests } from "@/lib/stripe/auto-topup";

function identity(subject: string): UsageIdentity {
  return {
    issuer: "https://pymthouse.com/api/v1/oidc",
    client_id: "app_test_overage",
    usage_subject: subject,
    usage_subject_type: "external_user_id",
  };
}

function withOpenMeterConfigured(t: test.TestContext) {
  const prevUrl = process.env.OPENMETER_URL;
  const prevKey = process.env.OPENMETER_API_KEY;
  const prevLive = process.env.OPENMETER_TEST_LIVE;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.OPENMETER_URL;
    else process.env.OPENMETER_URL = prevUrl;
    if (prevKey === undefined) delete process.env.OPENMETER_API_KEY;
    else process.env.OPENMETER_API_KEY = prevKey;
    if (prevLive === undefined) delete process.env.OPENMETER_TEST_LIVE;
    else process.env.OPENMETER_TEST_LIVE = prevLive;
    __resetSignerBalanceCachesForTests();
    __setTryAutoTopUpIfEnabledForTests(null);
    __setBalanceAuthorityForTests(null);
  });

  __setBalanceAuthorityForTests(async () => "openmeter");
  process.env.OPENMETER_URL = "https://us.api.konghq.com/v3/openmeter";
  process.env.OPENMETER_API_KEY = "om_test_key";
  process.env.OPENMETER_TEST_LIVE = "1";
  __resetSignerBalanceCachesForTests();
  __setTryAutoTopUpIfEnabledForTests(async () => ({
    status: "skipped",
    reason: "test",
  }));
}

test("buildSignerBalanceCheck is undefined when OpenMeter is not configured", (t) => {
  const prevUrl = process.env.OPENMETER_URL;
  const prevKey = process.env.OPENMETER_API_KEY;
  const prevLive = process.env.OPENMETER_TEST_LIVE;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.OPENMETER_URL;
    else process.env.OPENMETER_URL = prevUrl;
    if (prevKey === undefined) delete process.env.OPENMETER_API_KEY;
    else process.env.OPENMETER_API_KEY = prevKey;
    if (prevLive === undefined) delete process.env.OPENMETER_TEST_LIVE;
    else process.env.OPENMETER_TEST_LIVE = prevLive;
    __resetSignerBalanceCachesForTests();
  });
  delete process.env.OPENMETER_URL;
  delete process.env.OPENMETER_API_KEY;
  delete process.env.OPENMETER_TEST_LIVE;
  __resetSignerBalanceCachesForTests();
  assert.equal(buildSignerBalanceCheck(), undefined);
});

test("buildSignerBalanceCheck rejects zero spendable without overage", async (t) => {
  withOpenMeterConfigured(t);

  seedSignerSpendableBalance("app_test_overage", "eu_zero", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_zero", false);

  const check = buildSignerBalanceCheck();
  assert.ok(check);

  await assert.rejects(
    async () => {
      await check({
        identity: identity("eu_zero"),
        expiry: Math.floor(Date.now() / 1000) + 60,
        payload: {},
        request: new Request("http://localhost/authorize"),
      });
    },
    (err: unknown) =>
      err instanceof WebhookError &&
      err.status === 483 &&
      // Chargeable lookup is env-dependent for this fixture app: false →
      // no_payment_method; null/true with overage closed → overage_not_available.
      (err.message === "Payment method required" ||
        err.message === "Add funds to continue"),
  );
});

test("buildSignerBalanceCheck allows zero spendable when overage eligible", async (t) => {
  withOpenMeterConfigured(t);

  seedSignerSpendableBalance("app_test_overage", "eu_overage", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_overage", true);

  const check = buildSignerBalanceCheck();
  assert.ok(check);

  const result = await check({
    identity: identity("eu_overage"),
    expiry: Math.floor(Date.now() / 1000) + 60,
    payload: {},
    request: new Request("http://localhost/authorize"),
  });
  assert.ok(result && typeof result === "object" && "expiry" in result);
  assert.ok(
    (result as { expiry: number }).expiry > Math.floor(Date.now() / 1000),
  );
});

test("buildSignerBalanceCheck allows positive spendable without overage", async (t) => {
  withOpenMeterConfigured(t);

  seedSignerSpendableBalance("app_test_overage", "eu_funded", "5000000");
  seedSignerOverageEligibility("app_test_overage", "eu_funded", false);

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  const result = await check({
    identity: identity("eu_funded"),
    expiry: Math.floor(Date.now() / 1000) + 60,
    payload: {},
    request: new Request("http://localhost/authorize"),
  });
  assert.ok(result && typeof result === "object" && "expiry" in result);
});

test("buildSignerBalanceCheck rejects non-integer balance", async (t) => {
  withOpenMeterConfigured(t);

  seedSignerSpendableBalance("app_test_overage", "eu_bad", "not-micros");

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => {
      await check({
        identity: identity("eu_bad"),
        expiry: Math.floor(Date.now() / 1000) + 60,
        payload: {},
        request: new Request("http://localhost/authorize"),
      });
    },
    (err: unknown) => err instanceof WebhookError && err.status === 503,
  );
});

test("buildSignerBalanceCheck denies when auto-top-up throws", async (t) => {
  withOpenMeterConfigured(t);
  t.after(() => __setTryAutoTopUpIfEnabledForTests(null));
  __setTryAutoTopUpIfEnabledForTests(async () => {
    throw new Error("stripe down");
  });

  seedSignerSpendableBalance("app_test_overage", "eu_topup_err", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_topup_err", false);

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => {
      await check({
        identity: identity("eu_topup_err"),
        expiry: Math.floor(Date.now() / 1000) + 60,
        payload: {},
        request: new Request("http://localhost/authorize"),
      });
    },
    (err: unknown) => err instanceof WebhookError && err.status === 483,
  );
});

test("buildSignerBalanceCheck allows zero spendable after auto-top-up charge", async (t) => {
  withOpenMeterConfigured(t);
  t.after(() => __setTryAutoTopUpIfEnabledForTests(null));
  __setTryAutoTopUpIfEnabledForTests(async () => ({
    status: "charged",
    paymentIntentId: "pi_reload",
    grantedUsdMicros: "10000000",
  }));

  seedSignerSpendableBalance("app_test_overage", "eu_reload", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_reload", false);

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  const result = await check({
    identity: identity("eu_reload"),
    expiry: Math.floor(Date.now() / 1000) + 60,
    payload: {},
    request: new Request("http://localhost/authorize"),
  });
  assert.ok(result && typeof result === "object" && "expiry" in result);
});

test("buildSignerBalanceCheck prefers auto-top-up over overage when both apply", async (t) => {
  withOpenMeterConfigured(t);
  t.after(() => __setTryAutoTopUpIfEnabledForTests(null));
  let topUpCalls = 0;
  __setTryAutoTopUpIfEnabledForTests(async () => {
    topUpCalls += 1;
    return {
      status: "charged",
      paymentIntentId: "pi_reload_overage",
      grantedUsdMicros: "25000000",
    };
  });

  seedSignerSpendableBalance("app_test_overage", "eu_topup_over_overage", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_topup_over_overage", true);

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  const result = await check({
    identity: identity("eu_topup_over_overage"),
    expiry: Math.floor(Date.now() / 1000) + 60,
    payload: {},
    request: new Request("http://localhost/authorize"),
  });
  assert.ok(result && typeof result === "object" && "expiry" in result);
  assert.equal(topUpCalls, 1);
});

function authorize(check: NonNullable<ReturnType<typeof buildSignerBalanceCheck>>, subject: string) {
  return check({
    identity: identity(subject),
    expiry: Math.floor(Date.now() / 1000) + 60,
    payload: {},
    request: new Request("http://localhost/authorize"),
  });
}

test("buildSignerBalanceCheck never auto-tops-up or extends overage for an M4 app", async (t) => {
  withOpenMeterConfigured(t);
  __setBalanceAuthorityForTests(async () => "m4");
  let topUpCalls = 0;
  __setTryAutoTopUpIfEnabledForTests(async () => {
    topUpCalls += 1;
    return { status: "charged", paymentIntentId: "pi_never", grantedUsdMicros: "10000000" };
  });
  seedSignerSpendableBalance("app_test_overage", "eu_m4", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_m4", true);

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => authorize(check, "eu_m4"),
    (err: unknown) => err instanceof WebhookError && err.status === 483,
  );
  assert.equal(topUpCalls, 0);
});

test("buildSignerBalanceCheck refuses an M4 app even with OpenMeter balance left", async (t) => {
  withOpenMeterConfigured(t);
  __setBalanceAuthorityForTests(async () => "m4");
  seedSignerSpendableBalance("app_test_overage", "eu_m4_funded", "50000000");

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => authorize(check, "eu_m4_funded"),
    (err: unknown) => err instanceof WebhookError && err.status === 483 && /router token/.test(err.message),
  );
});

test("buildSignerBalanceCheck still authorizes an OpenMeter app with balance", async (t) => {
  withOpenMeterConfigured(t);
  __setBalanceAuthorityForTests(async () => "openmeter");
  seedSignerSpendableBalance("app_test_overage", "eu_om_funded", "50000000");

  const check = buildSignerBalanceCheck();
  assert.ok(check);
  const result = await authorize(check, "eu_om_funded");
  assert.ok(result && typeof result === "object" && "expiry" in result);
});

test("buildSignerBalanceCheck fails closed when the balance authority cannot be read", async (t) => {
  withOpenMeterConfigured(t);
  __setBalanceAuthorityForTests(async () => {
    throw new Error("db down");
  });
  let topUpCalls = 0;
  __setTryAutoTopUpIfEnabledForTests(async () => {
    topUpCalls += 1;
    return { status: "skipped", reason: "test" };
  });
  seedSignerSpendableBalance("app_test_overage", "eu_authority_down", "0");
  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => authorize(check, "eu_authority_down"),
    (err: unknown) => err instanceof WebhookError && err.status !== 483,
  );
  assert.equal(topUpCalls, 0);
});

test("buildSignerBalanceCheck does not authorize on funding_pending, even when overage eligible", async (t) => {
  withOpenMeterConfigured(t);
  __setTryAutoTopUpIfEnabledForTests(async () => ({ status: "funding_pending", paymentIntentId: "pi_pending" }));
  seedSignerSpendableBalance("app_test_overage", "eu_pending", "0");
  seedSignerOverageEligibility("app_test_overage", "eu_pending", true);
  const check = buildSignerBalanceCheck();
  assert.ok(check);
  await assert.rejects(
    async () => authorize(check, "eu_pending"),
    (err: unknown) => err instanceof WebhookError && err.status === 483,
  );
});

test("__resetSignerBalanceCachesForTests is test-only", () => {
  assert.doesNotThrow(() => __resetSignerBalanceCachesForTests());
});
