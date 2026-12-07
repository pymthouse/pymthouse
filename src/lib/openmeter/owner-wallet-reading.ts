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
import { getHostedAdminClient, isHostedAdminClientAvailable } from "@/lib/openmeter/admin-client";
import { getHostedOpenMeterUrl } from "@/lib/openmeter/constants";
import { buildOwnerCustomerKey, buildOwnerMeterSubjects } from "@/lib/openmeter/customer-key";
import {
  decimalDollarsToUsdMicros,
  listKonnectCreditGrants,
  readKonnectUsdCreditBalance,
  type KonnectCreditGrantRow,
} from "@/lib/openmeter/konnect-credits";
import { findOpenMeterPlanByKey, readUsageDiscountUsdMicrosFromPlanBody } from "@/lib/openmeter/owner-allowance-plan";
import { isOwnerPaidPlanKey } from "@/lib/openmeter/owner-paid-key";
import { isOwnerStarterPlanKey } from "@/lib/openmeter/owner-starter-key";
import { shouldUseKonnectRoutes } from "@/lib/openmeter/route-mode";
import { querySubjectsUsedUsdMicrosStrict } from "@/lib/openmeter/spendable-allowance";
import {
  listOpenMeterSubscriptionsForCustomer,
  type OpenMeterSubscriptionView,
} from "@/lib/openmeter/subscription-read";
import { parseIncludedUsdMicros } from "@/lib/starter-default-plan-display";

export type OwnerWalletPlan = "starter" | "paid" | "none";

export type OwnerWalletReading =
  /** OpenMeter has no wallet for the payer. */
  | { kind: "none" }
  | {
      kind: "read";
      /** Credit spendable now (Konnect `live`); negative when the wallet owes. */
      balanceUsdMicros: bigint;
      /**
       * The part of a positive balance that was paid for, and the rest, which was granted free. Konnect keeps
       * no remainder per grant, so free credit is taken as spent first: paid is the balance up to what the
       * payer paid in. Both are zero when the balance is not positive.
       */
      paidUsdMicros: bigint;
      freeUsdMicros: bigint;
      /** Credit booked but not yet spendable (Konnect `pending`), such as a payment still arriving. */
      pendingUsdMicros: bigint;
      /** The Starter plan's included usage left in this cycle; zero on any other plan. */
      trialUsdMicros: bigint;
      plan: OwnerWalletPlan;
    }
  | { kind: "unreadable"; detail: string };

export type OwnerWalletReader = (input: {
  payerId: string;
  /** Public client ids whose usage the wallet paid: the default app's and the payer's own apps'. */
  meterClientIds: string[];
}) => Promise<OwnerWalletReading>;

/** Where a wallet is read from. Every read throws on failure; none creates anything. */
export type OwnerWalletSource = {
  /** Whether hosted OpenMeter is configured on Konnect routes. */
  configured: () => boolean;
  findCustomerId: (customerKey: string) => Promise<string | null>;
  /** Decimal dollar strings, as Konnect answers them; null when the balance cannot be read. */
  creditBalance: (customerId: string) => Promise<{ live: string; pending: string } | null>;
  /** The wallet's credit grants, every page. */
  grants: (customerId: string) => Promise<KonnectCreditGrantRow[]>;
  subscriptions: (customerId: string) => Promise<OpenMeterSubscriptionView[]>;
  /** The plan's included usage per cycle, zero when it has none. */
  includedUsdMicros: (subscription: OpenMeterSubscriptionView) => Promise<bigint>;
  usedUsdMicros: (subjects: string[], start: string, end: string) => Promise<bigint>;
  now: () => Date;
};

/** Grant sources that were paid for (grant-allowance.ts names a grant `pymthouse <source>`). */
const PAID_GRANT_NAMES = new Set(["pymthouse topup", "pymthouse onramp"]);

/** What the payer paid into the wallet: active USD grants from a paid source. Unknown sources count as free. */
function paidInUsdMicros(grants: KonnectCreditGrantRow[]): bigint {
  let total = 0n;
  for (const grant of grants) {
    if (grant.status && grant.status !== "active") continue;
    if (grant.currency && grant.currency.toUpperCase() !== "USD") continue;
    if (!PAID_GRANT_NAMES.has(grant.name?.trim() ?? "")) continue;
    total += decimalDollarsToUsdMicros(grant.amount ?? "0");
  }
  return total;
}

/** Free credit is taken as spent first: a positive balance is paid up to what was paid in, the rest free. */
function splitBalance(balanceUsdMicros: bigint, paidInUsdMicros: bigint): { paidUsdMicros: bigint; freeUsdMicros: bigint } {
  if (balanceUsdMicros <= 0n) return { paidUsdMicros: 0n, freeUsdMicros: 0n };
  if (balanceUsdMicros <= paidInUsdMicros) return { paidUsdMicros: balanceUsdMicros, freeUsdMicros: 0n };
  return { paidUsdMicros: paidInUsdMicros, freeUsdMicros: balanceUsdMicros - paidInUsdMicros };
}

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
      const balance = await source.creditBalance(customerId);
      if (!balance) return { kind: "unreadable", detail: "The credit balance could not be read" };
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
      const balanceUsdMicros = decimalDollarsToUsdMicros(balance.live);
      const { paidUsdMicros, freeUsdMicros } = splitBalance(balanceUsdMicros, paidInUsdMicros(await source.grants(customerId)));
      return {
        kind: "read",
        balanceUsdMicros,
        paidUsdMicros,
        freeUsdMicros,
        pendingUsdMicros: decimalDollarsToUsdMicros(balance.pending),
        trialUsdMicros,
        plan,
      };
    } catch (err) {
      return { kind: "unreadable", detail: errorText(err) };
    }
  };
}

const CUSTOMER_PAGE_SIZE = 100;
const CUSTOMER_PAGE_LIMIT = 20;

/**
 * Konnect's `key` filter is a case-insensitive partial match, and an owner's compound keys contain their id,
 * so every page is searched for the exact key. Never "no customer" on a page it did not see.
 */
async function findKonnectCustomerId(customerKey: string): Promise<string | null> {
  const client = getHostedAdminClient();
  for (let page = 1; page <= CUSTOMER_PAGE_LIMIT; page++) {
    const listed = await client.customers.list({ key: customerKey, page, pageSize: CUSTOMER_PAGE_SIZE });
    const items = listed?.items ?? [];
    const exact = items.find((item) => item.key === customerKey);
    if (exact) return exact.id;
    if (items.length < CUSTOMER_PAGE_SIZE) return null;
  }
  throw new Error(`More than ${CUSTOMER_PAGE_LIMIT * CUSTOMER_PAGE_SIZE} customers match ${customerKey}`);
}

const konnectOwnerWalletSource: OwnerWalletSource = {
  configured: () =>
    isHostedAdminClientAvailable() &&
    shouldUseKonnectRoutes(getHostedOpenMeterUrl(), process.env.OPENMETER_API_KEY?.trim()),
  findCustomerId: findKonnectCustomerId,
  creditBalance: (customerId) => readKonnectUsdCreditBalance({ customerId }),
  grants: (customerId) => listKonnectCreditGrants({ customerId }),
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
