import assert from "node:assert/strict";
import test from "node:test";

import { __setBalanceAuthorityForTests, M4BalanceAppError } from "@/lib/clearinghouse/authority";
import { createOnRampSession } from "@/lib/onramp/sessions";
import { changeAppUserSubscriptionPlan, createEndUserCheckout } from "@/lib/openmeter/subscriptions-billing";

/** An app on the clearinghouse takes no OpenMeter money: each path refuses before it reads or writes anything. */
test("an app on the clearinghouse refuses plan checkouts, plan changes and on-ramp deposits", async (t) => {
  __setBalanceAuthorityForTests(async () => "m4");
  t.after(() => __setBalanceAuthorityForTests(null));
  const refused = (err: unknown) => err instanceof M4BalanceAppError && err.code === "m4_balance_authority";

  await assert.rejects(
    () =>
      createEndUserCheckout({
        clientId: "app_m4",
        externalUserId: "user_1",
        planId: "plan_1",
        successUrl: "https://example.test/ok",
        cancelUrl: "https://example.test/cancel",
      }),
    refused,
  );
  await assert.rejects(
    () => changeAppUserSubscriptionPlan({ clientId: "app_m4", externalUserId: "user_1", planId: "plan_1" }),
    refused,
  );
  await assert.rejects(
    () =>
      createOnRampSession({
        clientId: "app_m4",
        externalUserId: "user_1",
        depositWalletAddress: "0x0000000000000000000000000000000000000001",
        onRampTransactionId: "tx_1",
      }),
    refused,
  );
});
