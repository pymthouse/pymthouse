/**
 * A read-only look at a payer's OpenMeter owner wallet, for moving it into their builder account
 * (docs/adr-app-tenants.md, "Moving an owner").
 *
 * Unlike the gate's readers, it creates nothing: no customer, no subscription. The Konnect org is shared
 * by staging and production, and a dry run must leave no trace. It never mistakes an unreadable figure
 * for zero: anything it cannot read makes the whole reading `unreadable`. It reads Konnect only, whose
 * customer lookup reports failures instead of answering "no such customer".
 */
import { calendarMonthBoundsUtc } from "@/lib/billing-utils";
import { getHostedAdminClient } from "@/lib/openmeter/admin-client";
import { buildOwnerCustomerKey, buildOwnerMeterSubjects } from "@/lib/openmeter/customer-key";
import { findOpenMeterPlanByKey, readUsageDiscountUsdMicrosFromPlanBody } from "@/lib/openmeter/owner-allowance-plan";
import { isOwnerPaidPlanKey } from "@/lib/openmeter/owner-paid-key";
import { isOwnerStarterPlanKey } from "@/lib/openmeter/owner-starter-key";
import { querySubjectsUsedUsdMicrosStrict } from "@/lib/openmeter/spendable-allowance";
import {
  listOpenMeterSubscriptionsForCustomer,
  type OpenMeterSubscriptionView,
} from "@/lib/openmeter/subscription-read";
import {
  konnectWalletCreditSource,
  readWalletCredit,
  type WalletCredit,
  type WalletCreditSource,
} from "@/lib/openmeter/wallet-credit-reading";
import { parseIncludedUsdMicros } from "@/lib/starter-default-plan-display";

export type OwnerWalletPlan = "starter" | "paid" | "none";

export type OwnerWalletReading =
  /** OpenMeter has no wallet for the payer. */
  | { kind: "none" }
  | (WalletCredit & {
      kind: "read";
      /** The Starter plan's included usage left in this cycle; zero on any other plan. */
      trialUsdMicros: bigint;
      plan: OwnerWalletPlan;
    })
  | { kind: "unreadable"; detail: string };

export type OwnerWalletReader = (input: {
  payerId: string;
  /** Public client ids whose usage the wallet paid: the default app's and the payer's own apps'. */
  meterClientIds: string[];
}) => Promise<OwnerWalletReading>;

/** Where a wallet is read from. Every read throws on failure; none creates anything. */
export type OwnerWalletSource = WalletCreditSource & {
  subscriptions: (customerId: string) => Promise<OpenMeterSubscriptionView[]>;
  /** The plan's included usage per cycle, zero when it has none. */
  includedUsdMicros: (subscription: OpenMeterSubscriptionView) => Promise<bigint>;
  usedUsdMicros: (subjects: string[], start: string, end: string) => Promise<bigint>;
  now: () => Date;
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function trialLeft(
  source: OwnerWalletSource,
  starter: OpenMeterSubscriptionView,
  subjects: string[],
): Promise<bigint> {
  const included = await source.includedUsdMicros(starter);
  const cycle = calendarMonthBoundsUtc(source.now());
  const used = await source.usedUsdMicros(subjects, cycle.start, cycle.end);
  return used >= included ? 0n : included - used;
}

export function ownerWalletReader(source: OwnerWalletSource): OwnerWalletReader {
  return async ({ payerId, meterClientIds }) => {
    if (!source.configured()) return { kind: "unreadable", detail: "Hosted OpenMeter on Konnect is not configured" };
    try {
      const customerId = await source.findCustomerId(buildOwnerCustomerKey(payerId));
      if (!customerId) return { kind: "none" };
      // Unknown grant sources count as free, which the owner move draws from promo: nothing is dropped.
      const read = await readWalletCredit(source, customerId);
      if (!read) return { kind: "unreadable", detail: "The credit balance could not be read" };
      const active = (await source.subscriptions(customerId)).filter((subscription) => subscription.status === "active");
      const starter = active.find((subscription) => isOwnerStarterPlanKey(subscription.planKey));
      let plan: OwnerWalletPlan = "none";
      let trialUsdMicros = 0n;
      if (active.some((subscription) => isOwnerPaidPlanKey(subscription.planKey))) {
        plan = "paid";
      } else if (starter) {
        plan = "starter";
        trialUsdMicros = await trialLeft(source, starter, buildOwnerMeterSubjects(payerId, meterClientIds));
      }
      return { kind: "read", ...read.credit, trialUsdMicros, plan };
    } catch (err) {
      return { kind: "unreadable", detail: errorText(err) };
    }
  };
}

const konnectOwnerWalletSource: OwnerWalletSource = {
  ...konnectWalletCreditSource,
  subscriptions: (customerId) => listOpenMeterSubscriptionsForCustomer(getHostedAdminClient(), customerId),
  includedUsdMicros: async (subscription) => {
    const client = getHostedAdminClient();
    const planKey = subscription.planKey?.trim();
    const planId =
      subscription.planId?.trim() || (planKey ? (await findOpenMeterPlanByKey(client, planKey))?.id : undefined);
    if (!planId) throw new Error("The Starter subscription's plan could not be found");
    return parseIncludedUsdMicros(readUsageDiscountUsdMicrosFromPlanBody(await client.plans.get(planId))) ?? 0n;
  },
  usedUsdMicros: querySubjectsUsedUsdMicrosStrict,
  now: () => new Date(),
};

export const readOwnerWallet: OwnerWalletReader = ownerWalletReader(konnectOwnerWalletSource);
