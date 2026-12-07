import assert from "node:assert/strict";
import test from "node:test";

import { createSandboxGrantTopUp, SandboxGrantTopUpError, type SandboxGrantTopUpDeps } from "@/lib/billing/sandbox-grant-top-up";

const APP = { id: "dev_app_1", ownerId: "owner_1", oidcClientId: "oidc_1" };

function arrange(m4 = true) {
  const calls: unknown[] = [];
  const deps: SandboxGrantTopUpDeps = {
    isM4: async () => m4,
    publicClientId: async () => "app_public",
    checkout: async (input) => {
      calls.push(input);
      return { checkoutUrl: "https://checkout.example/cs_1", sessionId: "cs_1", amountUsdMicros: String(input.amountUsdMicros) };
    },
  };
  return { deps, calls };
}

test("an app's owner funds its sandbox grant on the platform key", async () => {
  const { deps, calls } = arrange();
  await createSandboxGrantTopUp({ app: APP, userId: "owner_1", amountUsdMicros: 25_000_000n }, deps);
  assert.deepEqual(calls, [
    {
      ownerUserId: "owner_1",
      publicClientId: "app_public",
      amountUsdMicros: 25_000_000n,
      successUrl: undefined,
      cancelUrl: undefined,
      idempotencyKey: undefined,
      fundsSandbox: true,
    },
  ]);
});

test("only the owner pays, and only for an app on the clearinghouse", async () => {
  const refusal = (p: Promise<unknown>) => p.then(() => assert.fail("not refused"), (e: unknown) => e as SandboxGrantTopUpError);
  const admin = arrange();
  const notOwner = await refusal(createSandboxGrantTopUp({ app: APP, userId: "provider_admin", amountUsdMicros: 1n }, admin.deps));
  assert.deepEqual([notOwner.code, notOwner.status], ["not_owner", 403]);
  const openMeter = arrange(false);
  const off = await refusal(createSandboxGrantTopUp({ app: APP, userId: "owner_1", amountUsdMicros: 1n }, openMeter.deps));
  assert.deepEqual([off.code, off.status], ["not_on_clearinghouse", 409]);
  assert.equal(admin.calls.length + openMeter.calls.length, 0);
});
