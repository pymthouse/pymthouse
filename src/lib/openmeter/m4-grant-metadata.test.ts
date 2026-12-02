import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type { ResolvedBillingIdentity } from "@/lib/openmeter/billing-identity";
import {
  buildEndUserCustomerKey,
  buildOwnerCustomerKey,
  buildSandboxEndUserCustomerKey,
} from "@/lib/openmeter/customer-key";
import { grantBindingCustomerKey } from "@/lib/openmeter/m4-grant-metadata";

const OWNER = randomUUID();
const END_USER = buildEndUserCustomerKey(randomUUID());

function identity(overrides: Partial<ResolvedBillingIdentity>): ResolvedBillingIdentity {
  return {
    customerKey: END_USER,
    payerCustomerKey: END_USER,
    payerKind: "end_user",
    isOwner: false,
    sharesOwnerCostRail: false,
    actorEndUserId: END_USER,
    actorExternalUserId: "user_1",
    publicClientId: "app_public",
    developerAppId: "dev_app_1",
    ...overrides,
  };
}

test("an end user's own live and sandbox customers carry the grant binding", () => {
  assert.equal(grantBindingCustomerKey(identity({})), END_USER);
  const sandbox = buildSandboxEndUserCustomerKey(END_USER.replace(/^eu_/, ""));
  assert.equal(grantBindingCustomerKey(identity({ customerKey: sandbox, payerCustomerKey: sandbox })), sandbox);
});

test("the owner's shared wallet is never stamped, so a sandbox route cannot redirect it", () => {
  // What resolveOpenMeterBillingIdentity returns for the app owner's bare id.
  const ownerWallet = buildOwnerCustomerKey(OWNER);
  const owner = identity({
    customerKey: ownerWallet,
    payerCustomerKey: ownerWallet,
    payerKind: "platform_user",
    payerPlatformUserId: OWNER,
    isOwner: true,
    sharesOwnerCostRail: true,
    actorEndUserId: OWNER,
    actorExternalUserId: OWNER,
  });
  assert.equal(grantBindingCustomerKey(owner), null);
});
