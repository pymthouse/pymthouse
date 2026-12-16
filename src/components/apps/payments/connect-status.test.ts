import assert from "node:assert/strict";
import test from "node:test";

import {
  connectBadgeLabel,
  connectUiFlags,
  planeSwitchConfirmMessage,
} from "./connect-status";
import type { ConnectPlaneSummary, StripeStatus } from "./types";

function status(partial: Partial<StripeStatus> = {}): StripeStatus {
  return {
    status: "disconnected",
    openmeterStripeAppId: null,
    openmeterBillingProfileId: null,
    defaultCurrency: "usd",
    connectedAt: null,
    ...partial,
  };
}

function plane(partial: Partial<ConnectPlaneSummary> = {}): ConnectPlaneSummary {
  return {
    stripeConnectedAccountId: "acct_target",
    chargesEnabled: true,
    detailsSubmitted: true,
    connectedAt: null,
    ready: true,
    ...partial,
  };
}

test("an app with no account offers nothing to disconnect", () => {
  const flags = connectUiFlags(status());
  assert.equal(flags.hasAccount, false);
  assert.equal(flags.pendingOnboarding, false);
  assert.equal(flags.canDisconnect, false);
  assert.equal(connectBadgeLabel(flags, undefined), "disconnected");
});

test("an account is ready only with charges enabled and details submitted", () => {
  const account = { stripeConnectedAccountId: "acct_1" };
  const ready = connectUiFlags(
    status({ ...account, stripeChargesEnabled: true, stripeDetailsSubmitted: true }),
  );
  assert.equal(ready.merchantReady, true);
  assert.equal(connectBadgeLabel(ready, undefined), "connected");

  for (const partial of [
    { stripeChargesEnabled: true, stripeDetailsSubmitted: false },
    { stripeChargesEnabled: false, stripeDetailsSubmitted: true },
  ]) {
    const flags = connectUiFlags(status({ ...account, ...partial }));
    assert.equal(flags.merchantReady, false);
    assert.equal(flags.pendingOnboarding, true);
    assert.equal(connectBadgeLabel(flags, undefined), "pending");
  }
});

test("a legacy OpenMeter link can be disconnected but still needs an account", () => {
  const flags = connectUiFlags(status({ openmeterBillingProfileId: "prof_1" }));
  assert.equal(flags.merchantReady, false);
  assert.equal(flags.canDisconnect, true);
  assert.equal(connectBadgeLabel(flags, "active"), "needs merchant connect");
});

test("switching to a ready plane says charges start immediately", () => {
  const message = planeSwitchConfirmMessage({
    target: true,
    targetPlane: plane(),
    billingMode: "merchant",
  });
  assert.match(message, /from Sandbox to Live\?/);
  assert.match(message, /\(acct_target\), so it will start collecting immediately/);
  assert.doesNotMatch(message, /checkout will be blocked/);
});

test("switching a merchant app to an unready plane warns that checkout stops", () => {
  const unready = [
    { targetPlane: plane({ ready: false }), expected: /has not finished onboarding/ },
    { targetPlane: null, expected: /no Connected Account yet/ },
  ];
  for (const { targetPlane, expected } of unready) {
    const merchant = planeSwitchConfirmMessage({
      target: false,
      targetPlane,
      billingMode: "merchant",
    });
    assert.match(merchant, expected);
    assert.match(merchant, /checkout will be blocked/);

    const ownerPays = planeSwitchConfirmMessage({
      target: false,
      targetPlane,
      billingMode: "owner_rollup",
    });
    assert.match(ownerPays, expected);
    assert.doesNotMatch(ownerPays, /checkout will be blocked/);
  }
});
