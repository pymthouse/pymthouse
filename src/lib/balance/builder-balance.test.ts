import assert from "node:assert/strict";
import test from "node:test";

import {
  builderAccountJson,
  readBuilderAccountJson,
  readBuilderAccountBalance,
  type BuilderBalanceDeps,
} from "@/lib/balance/builder-balance";
import type { AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { ACTOR, fakeM4 } from "@/test-utils/clearinghouse";

const AS_OF = new Date("2026-12-06T10:00:00Z");
const APP = { developerAppId: "dev_default", publicClientId: "app_default" };
const M4: AppBalanceBinding = {
  appId: "dev_default",
  ownerId: "admin_1",
  authority: "m4",
  m4Tenants: { live: null, sandbox: ACTOR.tenantId },
};

function arrange(over: Partial<BuilderBalanceDeps> = {}) {
  const m4 = fakeM4(ACTOR, {
    allowance: { status: "active", grantedUsdMicros: 25_000_000n, spentUsdMicros: 1_500_000n, availableUsdMicros: 23_500_000n },
  });
  const deps: BuilderBalanceDeps = {
    builderAccountApp: async () => APP,
    loadBinding: async () => M4,
    livemode: async () => false,
    endUser: async (appId, externalUserId) => (appId === "dev_default" && externalUserId === "builder_1" ? { id: "eu1" } : null),
    m4: m4.port,
    now: () => AS_OF,
    platformStripeKey: () => ({ livemode: false }),
    ...over,
  };
  return { deps, m4 };
}

test("a builder's account is their allocation in the default app's tenant, and they can top it up on its plane", async () => {
  const { deps, m4 } = arrange();
  const balance = await readBuilderAccountBalance("builder_1", deps);
  assert.deepEqual(balance, {
    kind: "ok",
    canTopUp: true,
    asOf: AS_OF,
    availableUsdMicros: 23_500_000n,
    grantedUsdMicros: 25_000_000n,
    spentUsdMicros: 1_500_000n,
  });
  assert.deepEqual(m4.calls, [{ op: "getActor", tenantId: ACTOR.tenantId }]);
  assert.deepEqual(builderAccountJson(balance!), {
    state: "ok",
    canTopUp: true,
    asOf: "2026-12-06T10:00:00.000Z",
    availableUsdMicros: "23500000",
    grantedUsdMicros: "25000000",
    spentUsdMicros: "1500000",
  });
});

test("there is no builder account to show while the default app is on OpenMeter or missing", async () => {
  const onOpenMeter = arrange({ loadBinding: async () => ({ ...M4, authority: "openmeter" }) });
  assert.equal(await readBuilderAccountBalance("builder_1", onOpenMeter.deps), null);
  assert.equal(onOpenMeter.m4.calls.length, 0);
  const none = arrange({ builderAccountApp: async () => null });
  assert.equal(await readBuilderAccountBalance("builder_1", none.deps), null);
});

test("a builder who never paid has a real zero, and top-up is offered only on the platform key's plane", async () => {
  const { deps } = arrange();
  const fresh = await readBuilderAccountBalance("someone_new", deps);
  assert.equal(fresh?.kind, "ok");
  assert.equal(fresh?.kind === "ok" ? fresh.availableUsdMicros : null, 0n);
  for (const over of [
    { livemode: async () => null },
    { platformStripeKey: () => ({ livemode: true }) },
    { platformStripeKey: () => null },
  ] satisfies Partial<BuilderBalanceDeps>[]) {
    assert.equal((await readBuilderAccountBalance("builder_1", { ...deps, ...over }))?.canTopUp, false);
  }
});

test("an account the clearinghouse cannot read is unavailable, never $0", async () => {
  const { deps, m4 } = arrange();
  m4.next("getActor", { kind: "transient", detail: "HTTP 503" });
  const balance = await readBuilderAccountBalance("builder_1", deps);
  assert.deepEqual(balance, { kind: "unavailable", canTopUp: true });
  assert.deepEqual(builderAccountJson(balance!), { state: "unavailable", canTopUp: true });
});

test("a failed account read is shown as unavailable with no top-up, not thrown", async () => {
  const { deps } = arrange({
    loadBinding: async () => {
      throw new Error("db down");
    },
  });
  assert.deepEqual(await readBuilderAccountJson("builder_1", deps), { state: "unavailable", canTopUp: false });
});
