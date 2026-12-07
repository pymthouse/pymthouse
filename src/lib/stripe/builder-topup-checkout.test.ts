import assert from "node:assert/strict";
import test from "node:test";

import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import {
  BuilderTopUpError,
  createBuilderTopUpCheckout,
  type BuilderTopUpDeps,
} from "@/lib/stripe/builder-topup-checkout";

const APP = { developerAppId: "dev_default", publicClientId: "app_default" };
const M4: AppBalanceBinding = {
  appId: "dev_default",
  ownerId: "admin_1",
  authority: "m4",
  m4Tenants: { live: "t_live", sandbox: "t_sbx" },
};

function arrange(overrides: Partial<BuilderTopUpDeps> = {}) {
  const routed: unknown[] = [];
  const checkouts: Parameters<BuilderTopUpDeps["checkout"]>[0][] = [];
  const deps: BuilderTopUpDeps = {
    builderAccountApp: async () => APP,
    loadBinding: async () => M4,
    livemode: async () => true,
    builderAccount: async (_app, userId) => userId === "builder_1",
    platformStripeKey: () => ({ apiKey: "sk_live_x", livemode: true }),
    routing: async (input) => {
      routed.push(input);
      return { pymthouse_credit_authority: "m4", m4_payer_id: "builder_1" };
    },
    checkout: async (input) => {
      checkouts.push(input);
      return { checkoutUrl: "https://checkout.stripe.test/s", sessionId: "cs_1", amountUsdMicros: input.amountUsdMicros.toString() };
    },
    origin: () => "https://pymthouse.test",
    ...overrides,
  };
  return { deps, routed, checkouts };
}

const refusal = (input: Parameters<typeof createBuilderTopUpCheckout>[0], deps: BuilderTopUpDeps) =>
  createBuilderTopUpCheckout(input, deps).then(
    () => assert.fail("checkout created"),
    (e: unknown) => e as BuilderTopUpError,
  );

test("a builder's top-up is collected by PymtHouse, on the platform key's plane, for their own account", async () => {
  const { deps, routed, checkouts } = arrange();
  const result = await createBuilderTopUpCheckout({ userId: " builder_1 ", amountUsdMicros: 25_000_000n }, deps);
  assert.equal(result.checkoutUrl, "https://checkout.stripe.test/s");
  assert.deepEqual(routed, [{ app: "app_default", payer: { externalUserId: "builder_1" }, livemode: true, amountUsdMicros: 25_000_000n }]);
  assert.equal(checkouts.length, 1);
  const [checkout] = checkouts;
  assert.equal(checkout.apiKey, "sk_live_x");
  assert.deepEqual(checkout.metadata, {
    client_id: "app_default",
    external_user_id: "builder_1",
    pymthouse_credit_authority: "m4",
    m4_payer_id: "builder_1",
  });
  assert.equal("owner_user_id" in checkout.metadata, false, "never an owner-wallet payment");
  assert.equal(checkout.successUrl, "https://pymthouse.test/billing?topup=succeeded");
  assert.match(checkout.idempotencyKey, /^pymthouse-builder-topup:builder_1:25000000:/);
  await createBuilderTopUpCheckout({ userId: "builder_1", amountUsdMicros: 25_000_000n, idempotencyKey: " k1 " }, deps);
  assert.equal(checkouts[1].idempotencyKey, "pymthouse-builder-topup:builder_1:k1");
});

test("a builder's top-up is refused before Stripe is asked unless their account can take it", async () => {
  const { deps, checkouts, routed } = arrange();
  const onOpenMeter = await refusal(
    { userId: "builder_1", amountUsdMicros: 25_000_000n },
    { ...deps, loadBinding: async () => ({ ...M4, authority: "openmeter" }) },
  );
  assert.deepEqual([onOpenMeter.code, onOpenMeter.status], ["not_on_clearinghouse", 409]);
  const noApp = await refusal({ userId: "builder_1", amountUsdMicros: 25_000_000n }, { ...deps, builderAccountApp: async () => null });
  assert.equal(noApp.status, 503);
  const noStripe = await refusal({ userId: "builder_1", amountUsdMicros: 25_000_000n }, { ...deps, platformStripeKey: () => null });
  assert.equal(noStripe.status, 503);
  for (const plane of [false, null]) {
    const mismatch = await refusal({ userId: "builder_1", amountUsdMicros: 25_000_000n }, { ...deps, livemode: async () => plane });
    assert.deepEqual([mismatch.code, mismatch.status], ["plane_mismatch", 409]);
  }
  const suspended = await refusal({ userId: "someone_else", amountUsdMicros: 25_000_000n }, deps);
  assert.deepEqual([suspended.code, suspended.status], ["account_suspended", 403]);
  await assert.rejects(createBuilderTopUpCheckout({ userId: "builder_1", amountUsdMicros: 25_000_001n }, deps), /whole-cent/);
  assert.equal(routed.length, 0);
  assert.equal(checkouts.length, 0);
});
