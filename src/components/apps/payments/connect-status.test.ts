import assert from "node:assert/strict";
import test from "node:test";

import {
  connectUiFlags,
  modeSwitchEffects,
  summarizePayments,
} from "./connect-status";
import { statusFixture } from "./status-fixture";
import type { ConnectPlaneSummary } from "./types";

const ACCOUNT = { stripeConnectedAccountId: "acct_1" };
const READY = {
  ...ACCOUNT,
  stripeChargesEnabled: true,
  stripeDetailsSubmitted: true,
  stripePayoutsEnabled: true,
};

function plane(ready: boolean): ConnectPlaneSummary {
  return {
    stripeConnectedAccountId: "acct_target",
    chargesEnabled: ready,
    detailsSubmitted: ready,
    connectedAt: null,
    ready,
  };
}

test("an account is ready only with charges enabled and details submitted", () => {
  assert.equal(connectUiFlags(statusFixture(READY)).merchantReady, true);
  for (const missing of ["stripeChargesEnabled", "stripeDetailsSubmitted"]) {
    const flags = connectUiFlags(statusFixture({ ...READY, [missing]: false }));
    assert.equal(flags.merchantReady, false, missing);
  }
});

test("a legacy OpenMeter link can be disconnected without an account", () => {
  assert.equal(connectUiFlags(statusFixture()).canDisconnect, false);
  const legacy = connectUiFlags(
    statusFixture({ openmeterBillingProfileId: "prof_1" }),
  );
  assert.equal(legacy.hasAccount, false);
  assert.equal(legacy.canDisconnect, true);
});

test("each state leads to one next step", () => {
  const cases = [
    [{}, "set_up", "neutral"],
    [{ billingMode: "merchant" }, "set_up", "attention"],
    [ACCOUNT, "continue_setup", "attention"],
    [{ ...READY, stripeChargesEnabled: false }, "continue_setup", "attention"],
    [READY, "let_users_pay", "neutral"],
    [{ ...READY, billingMode: "merchant" }, "manage_in_stripe", "ready"],
  ] as const;
  for (const [partial, nextStep, tone] of cases) {
    const summary = summarizePayments(statusFixture(partial));
    assert.equal(summary.nextStep, nextStep);
    assert.equal(summary.tone, tone);
  }
});

test("paused payouts are called out once users are paying", () => {
  const summary = summarizePayments(
    statusFixture({ ...READY, billingMode: "merchant", stripePayoutsEnabled: false }),
  );
  assert.match(summary.detail, /Payouts to your bank are paused/);
});

test("going live warns about real charges, unless the live key is a test key", () => {
  const input = {
    target: true,
    targetPlane: plane(true),
    billingMode: "merchant",
  } as const;
  const real = modeSwitchEffects({ ...input, liveUsesTestKey: false }).join("\n");
  assert.match(real, /charged real money straight away/);

  const testKey = modeSwitchEffects({ ...input, liveUsesTestKey: true }).join("\n");
  assert.doesNotMatch(testKey, /straight away/);
  assert.match(testKey, /live key is a Stripe test key/);
});

test("switching to an unready mode warns only when users are the ones paying", () => {
  for (const [targetPlane, expected] of [
    [plane(false), /still needs its setup finished/],
    [null, /no Sandbox Stripe account yet/],
  ] as const) {
    const input = { target: false, targetPlane, liveUsesTestKey: false };
    const usersPay = modeSwitchEffects({ ...input, billingMode: "merchant" }).join("\n");
    assert.match(usersPay, expected);
    assert.match(usersPay, /can't buy paid plans/);
    const ownerPays = modeSwitchEffects({
      ...input,
      billingMode: "owner_rollup",
    }).join("\n");
    assert.match(ownerPays, expected);
    assert.doesNotMatch(ownerPays, /can't buy paid plans/);
  }
});
