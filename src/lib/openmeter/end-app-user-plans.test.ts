import assert from "node:assert/strict";
import test from "node:test";

import { endAppUserPlans, type PlanEndingPort } from "@/lib/openmeter/end-app-user-plans";
import type { OpenMeterSubscriptionView } from "@/lib/openmeter/subscription-read";

const STARTER = { planKey: "app_starter_key", openmeterPlanId: "om_starter" };

function sub(id: string, status: string, planKey: string): OpenMeterSubscriptionView {
  return { id, status, planKey, planId: null, customerId: "cus_1", activeFrom: null, activeTo: null };
}

function port(listed: OpenMeterSubscriptionView[]) {
  const calls: string[] = [];
  const ending: PlanEndingPort = {
    list: async () => listed,
    deleteScheduled: async (id) => {
      calls.push(`delete ${id}`);
    },
    cancelAtPeriodEnd: async (id) => {
      calls.push(`cancel ${id}`);
    },
  };
  return { ending, calls };
}

test("scheduled plans are deleted first, then live paid plans cancel at period end; Starter is left", async () => {
  const { ending, calls } = port([
    sub("live_paid", "active", "app_pro"),
    sub("next_starter", "scheduled", "app_starter_key"),
    sub("live_starter", "active", "app_starter_key"),
    sub("next_paid", "scheduled", "app_pro"),
    sub("ending", "canceled", "app_pro"),
    sub("ended", "inactive", "app_pro"),
  ]);
  assert.equal(await endAppUserPlans("cus_1", STARTER, ending), 2);
  assert.deepEqual(calls, ["delete next_starter", "delete next_paid", "cancel live_paid"]);
});

test("an app with no Starter plan has every live plan cancelled, and a customer with none is left alone", async () => {
  const live = port([sub("live", "active", "app_basic")]);
  assert.equal(await endAppUserPlans("cus_1", null, live.ending), 1);
  assert.deepEqual(live.calls, ["cancel live"]);
  const none = port([sub("ending", "canceled", "app_pro")]);
  assert.equal(await endAppUserPlans("cus_1", STARTER, none.ending), 0);
  assert.deepEqual(none.calls, []);
});

test("a failed cancel throws, so the move retries the customer", async () => {
  const { ending } = port([sub("live", "active", "app_pro")]);
  ending.cancelAtPeriodEnd = async () => {
    throw new Error("konnect 502");
  };
  await assert.rejects(() => endAppUserPlans("cus_1", STARTER, ending), /konnect 502/);
});
