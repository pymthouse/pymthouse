/**
 * Ending an app user's OpenMeter plans when their app moves to the clearinghouse (app-migration.ts). From the
 * flip their usage is paid from their allocation, so no plan may charge another period.
 *
 * It changes only subscriptions that exist and makes nothing: no customer, no Starter plan. The Konnect org
 * is shared by staging and production.
 *
 * - A plan not yet started is deleted: Konnect allows nothing else on one, and it would start charging. This
 *   goes first, because a scheduled successor blocks cancelling the live plan before it.
 * - A live paid plan is cancelled at the end of its period.
 * - A live Starter plan charges nothing and is left.
 */
import { buildOpenMeterPlanKey } from "@/lib/openmeter/plan-naming";
import { isAppUserStarterSubscription } from "@/lib/openmeter/app-user-subscription-lifecycle";
import { getHostedAdminClient } from "@/lib/openmeter/admin-client";
import { cancelKonnectSubscription, deleteKonnectSubscription } from "@/lib/openmeter/konnect-subscriptions";
import {
  isLiveSubscriptionStatus,
  isScheduledSubscriptionStatus,
} from "@/lib/openmeter/subscription-state";
import { listOpenMeterSubscriptionsForCustomer, type OpenMeterSubscriptionView } from "@/lib/openmeter/subscription-read";
import { selectStarterDefaultPlan } from "@/lib/starter-default-plan";

/** The app's Starter plan as its subscriptions name it; null when the app has none. */
export type StarterPlanIdentity = { planKey: string; openmeterPlanId: string | null } | null;

export type PlanEndingPort = {
  list: (customerId: string) => Promise<OpenMeterSubscriptionView[]>;
  deleteScheduled: (subscriptionId: string) => Promise<void>;
  cancelAtPeriodEnd: (subscriptionId: string) => Promise<void>;
};

/** How many of the customer's plans were ended: deleted before they started, or cancelled at period end. */
export async function endAppUserPlans(
  customerId: string,
  starter: StarterPlanIdentity,
  port: PlanEndingPort = konnectPlanEnding,
): Promise<number> {
  const listed = (await port.list(customerId)).filter((sub) => sub.id);
  const isStarter = (sub: OpenMeterSubscriptionView) =>
    isAppUserStarterSubscription(sub, starter?.planKey ?? "", starter?.openmeterPlanId ?? null);
  let ended = 0;
  for (const sub of listed.filter((s) => isScheduledSubscriptionStatus(s.status))) {
    await port.deleteScheduled(sub.id);
    if (!isStarter(sub)) ended += 1;
  }
  for (const sub of listed.filter((s) => isLiveSubscriptionStatus(s.status) && !isStarter(s))) {
    await port.cancelAtPeriodEnd(sub.id);
    ended += 1;
  }
  return ended;
}

/** The app's Starter plan, read without making one. */
export async function findStarterPlanIdentity(publicClientId: string): Promise<StarterPlanIdentity> {
  const starter = await selectStarterDefaultPlan(publicClientId);
  if (!starter) return null;
  return {
    planKey: buildOpenMeterPlanKey(publicClientId, starter.id),
    openmeterPlanId: starter.openmeterPlanId?.trim() || null,
  };
}

const konnectPlanEnding: PlanEndingPort = {
  list: (customerId) => listOpenMeterSubscriptionsForCustomer(getHostedAdminClient(), customerId),
  deleteScheduled: (subscriptionId) => deleteKonnectSubscription({ subscriptionId }),
  cancelAtPeriodEnd: async (subscriptionId) => {
    await cancelKonnectSubscription({ subscriptionId, timing: "next_billing_cycle" });
  },
};
