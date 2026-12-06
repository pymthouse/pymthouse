import assert from "node:assert/strict";
import test from "node:test";

import { PlatformGrantError, type PromoDraw } from "@/lib/clearinghouse/platform-grant";
import type { PromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";
import {
  grantMissingStarterCredits,
  grantStarterCredit,
  grantStarterCreditOnUse,
  type StarterCreditDeps,
} from "@/lib/clearinghouse/starter-credit";

const APP = { developerAppId: "dev_default", publicClientId: "app_default" };

function arrange(over: Partial<StarterCreditDeps> & { failWith?: Map<string, PlatformGrantError> } = {}) {
  const draws: PromoDraw[] = [];
  const deps: StarterCreditDeps = {
    builderApp: async () => APP,
    isBuilder: async (userId) => userId.startsWith("builder_"),
    ownerOverride: async (userId) => (userId === "builder_vip" ? 10_000_000n : null),
    platformAmount: async () => 5_000_000n,
    draw: async (draw) => {
      draws.push(draw);
      const failure = over.failWith?.get(draw.payerId);
      if (failure) throw failure;
      return { id: `e_${draw.payerId}`, status: "applied" } as PromoEntry;
    },
    alreadyGranted: async (_app, userId) => userId === "builder_done",
    ungranted: async () => [],
    ...over,
  };
  return { deps, draws };
}

test("a builder's starter credit is their override, else the platform's setting, and $0 is off", async () => {
  const { deps, draws } = arrange();
  assert.equal(await grantStarterCredit("builder_1", deps), "granted");
  assert.equal(await grantStarterCredit("builder_vip", deps), "granted");
  assert.deepEqual(
    draws.map((d) => [d.kind, d.payerId, d.amountUsdMicros]),
    [
      ["starter", "builder_1", 5_000_000n],
      ["starter", "builder_vip", 10_000_000n],
    ],
  );
  const off = arrange({ platformAmount: async () => 0n });
  assert.equal(await grantStarterCredit("builder_1", off.deps), "off");
  assert.equal(await grantStarterCredit("agent_0xabc", deps), "not_builder", "agents are not builders");
  assert.equal(off.draws.length, 0);
});

test("a starter credit the promo cannot cover, or M4 refuses, is reported, not thrown", async () => {
  const failWith = new Map([
    ["builder_short", new PlatformGrantError("insufficient_promo", "fund it")],
    ["builder_refused", new PlatformGrantError("refused", "no")],
    ["builder_down", new PlatformGrantError("unavailable", "503")],
  ]);
  const { deps } = arrange({ failWith });
  assert.equal(await grantStarterCredit("builder_short", deps), "insufficient");
  assert.equal(await grantStarterCredit("builder_refused", deps), "refused");
  assert.equal(await grantStarterCredit("builder_down", deps), "unavailable");
});

test("on use, only the platform default app's payers are granted, and nothing escapes", async () => {
  const { deps, draws } = arrange();
  await grantStarterCreditOnUse({ developerAppId: "dev_other", externalUserId: "builder_1" }, deps);
  await grantStarterCreditOnUse({ developerAppId: "dev_default", externalUserId: "builder_1" }, deps);
  await grantStarterCreditOnUse({ developerAppId: "dev_default", externalUserId: "builder_done" }, deps);
  assert.deepEqual(draws.map((d) => d.payerId), ["builder_1"], "an applied starter credit is not asked for again");
  const broken = arrange({
    isBuilder: async () => {
      throw new Error("db down");
    },
  });
  await grantStarterCreditOnUse({ developerAppId: "dev_default", externalUserId: "builder_1" }, broken.deps);
  const offPlatform = arrange({ builderApp: async () => null });
  await grantStarterCreditOnUse({ developerAppId: "dev_default", externalUserId: "builder_1" }, offPlatform.deps);
  assert.equal(offPlatform.draws.length, 0);
});

test("the batch grants builders oldest first and stops at the first the promo cannot cover", async () => {
  const failWith = new Map([["builder_3", new PlatformGrantError("insufficient_promo", "fund it")]]);
  const { deps, draws } = arrange({
    failWith,
    ungranted: async () => ["builder_1", "agent_x", "builder_3", "builder_4"],
  });
  assert.deepEqual(await grantMissingStarterCredits(10, deps), { granted: 1, skipped: 1, stoppedBy: "insufficient" });
  assert.deepEqual(draws.map((d) => d.payerId), ["builder_1", "builder_3"]);
  const offPlatform = arrange({ builderApp: async () => null });
  assert.deepEqual(await grantMissingStarterCredits(10, offPlatform.deps), { granted: 0, skipped: 0, stoppedBy: "unavailable" });
});
