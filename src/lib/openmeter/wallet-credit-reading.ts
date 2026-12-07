/**
 * A wallet's prepaid credit in OpenMeter, read without creating anything: its balance, split into the part
 * that was paid for and the part granted free, and credit still arriving. The owner wallet move and the app
 * user balance move read wallets through it.
 */
import { isHostedAdminClientAvailable } from "@/lib/openmeter/admin-client";
import { getHostedOpenMeterUrl } from "@/lib/openmeter/constants";
import { findKonnectCustomerId } from "@/lib/openmeter/konnect-customer-lookup";
import {
  decimalDollarsToUsdMicros,
  listKonnectCreditGrants,
  readKonnectUsdCreditBalance,
  type KonnectCreditGrantRow,
} from "@/lib/openmeter/konnect-credits";
import { shouldUseKonnectRoutes } from "@/lib/openmeter/route-mode";

/** Where a wallet's credit is read from. Every read throws on failure; none creates anything. */
export type WalletCreditSource = {
  /** Whether hosted OpenMeter is configured on Konnect routes. */
  configured: () => boolean;
  findCustomerId: (customerKey: string) => Promise<string | null>;
  /** Decimal dollar strings, as Konnect answers them; null when the balance cannot be read. */
  creditBalance: (customerId: string) => Promise<{ live: string; pending: string } | null>;
  /** The wallet's credit grants, every page. */
  grants: (customerId: string) => Promise<KonnectCreditGrantRow[]>;
};

export type WalletCredit = {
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
};

/** Grant sources that were paid for (grant-allowance.ts names a grant `pymthouse <source>`). */
const PAID_GRANT_NAMES = new Set(["pymthouse topup", "pymthouse onramp"]);
/** Grant sources that were granted free: the admin grant sources (GrantSource). */
const FREE_GRANT_NAMES = new Set(["pymthouse trial", "pymthouse manual", "pymthouse promo", "pymthouse plan_adjustment"]);

function counts(grant: KonnectCreditGrantRow): boolean {
  if (grant.status && grant.status !== "active") return false;
  return !grant.currency || grant.currency.toUpperCase() === "USD";
}

/** Names of the wallet's active USD grants from no source PymtHouse knows, so not known to be free. */
function unknownGrantNames(grants: KonnectCreditGrantRow[]): string[] {
  const names = grants.filter(counts).map((grant) => grant.name?.trim() ?? "");
  return [...new Set(names.filter((name) => !PAID_GRANT_NAMES.has(name) && !FREE_GRANT_NAMES.has(name)))];
}

/** What the payer paid into the wallet: active USD grants from a paid source. Unknown sources count as free. */
function paidInUsdMicros(grants: KonnectCreditGrantRow[]): bigint {
  let total = 0n;
  for (const grant of grants) {
    if (!counts(grant) || !PAID_GRANT_NAMES.has(grant.name?.trim() ?? "")) continue;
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

/**
 * The customer's credit, and the names of its grants from unknown sources (which count as free), or null
 * when its balance cannot be read.
 */
export async function readWalletCredit(
  source: WalletCreditSource,
  customerId: string,
): Promise<{ credit: WalletCredit; unknownGrantNames: string[] } | null> {
  const balance = await source.creditBalance(customerId);
  if (!balance) return null;
  const grants = await source.grants(customerId);
  const balanceUsdMicros = decimalDollarsToUsdMicros(balance.live);
  const { paidUsdMicros, freeUsdMicros } = splitBalance(balanceUsdMicros, paidInUsdMicros(grants));
  return {
    credit: { balanceUsdMicros, paidUsdMicros, freeUsdMicros, pendingUsdMicros: decimalDollarsToUsdMicros(balance.pending) },
    unknownGrantNames: unknownGrantNames(grants),
  };
}

export const konnectWalletCreditSource: WalletCreditSource = {
  configured: () =>
    isHostedAdminClientAvailable() &&
    shouldUseKonnectRoutes(getHostedOpenMeterUrl(), process.env.OPENMETER_API_KEY?.trim()),
  findCustomerId: findKonnectCustomerId,
  creditBalance: (customerId) => readKonnectUsdCreditBalance({ customerId }),
  grants: (customerId) => listKonnectCreditGrants({ customerId }),
};
