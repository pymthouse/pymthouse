/**
 * Resolve unbilled debt (USD micros) for soft-negative gating / invoice trigger.
 * Prefer OpenMeter invoice totals (gathering + unpaid open); fall back to
 * calendar-month meter usage only when the invoice list fails.
 */
import { calendarMonthBoundsUtc } from "@/lib/billing-utils";
import {
  getHostedAdminClient,
  isHostedAdminClientAvailable,
} from "@/lib/openmeter/admin-client";
import {
  ownerCostRailUserId,
  resolveOpenMeterBillingIdentity,
} from "@/lib/openmeter/billing-identity";
import { NETWORK_FEE_USD_MICROS_METER, getHostedOpenMeterUrl, isKonnectMeteringUrl } from "@/lib/openmeter/constants";
import { buildOwnerMeterSubjects } from "@/lib/openmeter/customer-key";
import {
  ensureOpenMeterCustomer,
  ensureOwnerCustomer,
  findOpenMeterCustomerByKey,
  listOwnedPublicClientIds,
} from "@/lib/openmeter/customers";
import { decimalDollarsToUsdMicros } from "@/lib/openmeter/konnect-credits";
import { konnectMeteringV1Fetch } from "@/lib/openmeter/konnect-admin-client";
import { getPlanDiscountUsdMicros } from "@/lib/openmeter/spendable-allowance";
import {
  ceilExactUsdMicrosSum,
  meterRowValueToNumber,
} from "@/lib/openmeter/usage-read";

/** Parse OpenMeter gathering invoice `totals.total` into USD micros. */
export function gatheringTotalUsdMicros(total: unknown): bigint | null {
  if (total == null) return null;
  try {
    if (typeof total === "number" && Number.isFinite(total)) {
      return decimalDollarsToUsdMicros(String(total));
    }
    if (typeof total === "string") {
      const trimmed = total.trim();
      if (!trimmed) return null;
      if (/^-?\d+$/.test(trimmed) && trimmed.length > 8) {
        return BigInt(trimmed);
      }
      return decimalDollarsToUsdMicros(trimmed);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Net meter estimate against usage already covered this cycle (never
 * negative). Callers fold included-plan total (consumed + remaining) and
 * already-collected Stripe money into `remainingIncludedUsdMicros` — the
 * name is historical; it is the full subtrahend, not remaining-only.
 *
 * Subtracting only leftover included usage left already-burned included
 * (and, before PaymentIntents were folded in, prepaid top-ups) inside
 * "unbilled" debt. Once spendable hit $0 the Available figure then read
 * as −(whole month's meter) instead of −(meter − already paid).
 */
export function netBillableMeterDebtUsdMicros(input: {
  meterUsdMicros: bigint;
  remainingIncludedUsdMicros: bigint;
}): bigint {
  const remaining =
    input.remainingIncludedUsdMicros > 0n
      ? input.remainingIncludedUsdMicros
      : 0n;
  return input.meterUsdMicros > remaining
    ? input.meterUsdMicros - remaining
    : 0n;
}

type InvoiceDebtRow = {
  status?: string | null;
  /** Konnect sometimes returns an embedded object; some paths send a bare id. */
  customer?: string | { id?: string | null } | null;
  customerId?: string | null;
  customer_id?: string | null;
  totals?: { total?: unknown } | null;
  createdAt?: string | number | Date | null;
  created_at?: string | number | Date | null;
  created?: string | number | Date | null;
};

function invoiceCustomerId(inv: InvoiceDebtRow): string | null {
  if (typeof inv.customer === "string") {
    const trimmed = inv.customer.trim();
    if (trimmed) return trimmed;
  } else {
    const embedded = inv.customer?.id?.trim();
    if (embedded) return embedded;
  }
  if (typeof inv.customerId === "string") {
    const trimmed = inv.customerId.trim();
    if (trimmed) return trimmed;
  }
  if (typeof inv.customer_id === "string") {
    const trimmed = inv.customer_id.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/** Invoice created-at as epoch ms, or null when missing / unparseable. */
function invoiceCreatedMs(inv: InvoiceDebtRow): number | null {
  const raw = inv.createdAt ?? inv.created_at ?? inv.created;
  if (raw == null) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Seconds vs millis: Stripe-style seconds are < 1e12.
    return raw < 1_000_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return null;
      return n < 1_000_000_000_000 ? n * 1000 : n;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function statusRoot(status: string): string {
  const lower = status.toLowerCase();
  const dot = lower.indexOf(".");
  return dot >= 0 ? lower.slice(0, dot) : lower;
}

function isPaidOrClosedStatus(status: string): boolean {
  const root = statusRoot(status);
  return (
    root === "paid" ||
    root === "void" ||
    root === "uncollectible" ||
    root === "deleted"
  );
}

function isUnpaidOpenStatus(status: string): boolean {
  const root = statusRoot(status);
  return (
    root === "draft" ||
    root === "issuing" ||
    root === "issued" ||
    root === "payment_processing" ||
    root === "overdue"
  );
}

function invoiceDebtContribution(
  inv: InvoiceDebtRow,
  customerId: string,
): { kind: "gathering" | "unpaid"; micros: bigint } | null {
  // Require an explicit match. Missing customer ids on an unfiltered Konnect
  // page must not count as "this customer" — that would invent debt for the
  // wrong subject and short-circuit the meter cross-check below.
  const invCustomer = invoiceCustomerId(inv);
  if (!invCustomer || invCustomer !== customerId) {
    return null;
  }
  const status = String(inv.status ?? "").trim();
  if (!status) return null;
  const micros = gatheringTotalUsdMicros(inv.totals?.total);
  if (micros == null) return null;

  const root = statusRoot(status);
  if (root === "gathering") {
    return { kind: "gathering", micros };
  }
  if (isPaidOrClosedStatus(status) || !isUnpaidOpenStatus(status)) {
    return null;
  }
  return { kind: "unpaid", micros };
}

/**
 * Debt from a successful invoice list: max gathering total + sum of unpaid
 * open invoices (draft/issued/overdue/…). Paid/void are excluded. Empty list
 * is 0 — do not fall through to meter.
 */
export function unbilledInvoiceDebtFromItems(
  items: InvoiceDebtRow[],
  customerId: string,
): bigint {
  let gatheringMax = 0n;
  let hasGathering = false;
  let unpaidOpenSum = 0n;

  for (const inv of items) {
    const contrib = invoiceDebtContribution(inv, customerId);
    if (!contrib) continue;
    if (contrib.kind === "gathering") {
      hasGathering = true;
      if (contrib.micros > gatheringMax) gatheringMax = contrib.micros;
      continue;
    }
    unpaidOpenSum += contrib.micros;
  }

  return (hasGathering ? gatheringMax : 0n) + unpaidOpenSum;
}

/**
 * Sum of `paid` invoice totals for this customer created at/after
 * `cycleStartMs`. Used to net the calendar-month meter estimate so
 * mid-cycle collections (owner OM Stripe app and merchant Custom Invoicing
 * alike) are not still counted as unbilled debt for the rest of the month.
 */
export function paidInvoiceTotalUsdMicrosSince(
  items: InvoiceDebtRow[],
  customerId: string,
  cycleStartMs: number,
): bigint {
  let paid = 0n;
  for (const inv of items) {
    const invCustomer = invoiceCustomerId(inv);
    if (!invCustomer || invCustomer !== customerId) continue;
    const status = String(inv.status ?? "").trim();
    if (!status || statusRoot(status) !== "paid") continue;
    const createdMs = invoiceCreatedMs(inv);
    if (createdMs == null || createdMs < cycleStartMs) continue;
    const micros = gatheringTotalUsdMicros(inv.totals?.total);
    if (micros == null || micros <= 0n) continue;
    paid += micros;
  }
  return paid;
}

/**
 * Konnect `customers` list filter is often ignored on `/v3/openmeter`. Prefer
 * `/metering/v1` with an explicit customer filter, then client-side match.
 */
async function listInvoicesViaMeteringV1(
  customerId: string,
): Promise<InvoiceDebtRow[] | null> {
  try {
    const params = new URLSearchParams();
    params.set("filter[customer_id][eq]", customerId);
    params.set("page[size]", "50");
    params.set("page[number]", "1");
    const listed = await konnectMeteringV1Fetch<{
      items?: InvoiceDebtRow[];
      data?: InvoiceDebtRow[];
    }>(`/billing/invoices?${params.toString()}`, { method: "GET" }, "unbilled-invoices");
    return listed?.items ?? listed?.data ?? [];
  } catch {
    try {
      const params = new URLSearchParams();
      params.set("filter[customer.id][eq]", customerId);
      params.set("page[size]", "50");
      const listed = await konnectMeteringV1Fetch<{
        items?: InvoiceDebtRow[];
        data?: InvoiceDebtRow[];
      }>(
        `/billing/invoices?${params.toString()}`,
        { method: "GET" },
        "unbilled-invoices",
      );
      return listed?.items ?? listed?.data ?? [];
    } catch {
      return null;
    }
  }
}

type InvoiceDebtLookup =
  | { ok: true; usdMicros: bigint; items: InvoiceDebtRow[] }
  | { ok: false };

async function lookupUnbilledInvoiceDebt(
  customerId: string,
): Promise<InvoiceDebtLookup> {
  if (!isHostedAdminClientAvailable()) {
    return { ok: false };
  }

  const openmeterUrl = getHostedOpenMeterUrl();
  if (isKonnectMeteringUrl(openmeterUrl)) {
    const viaMetering = await listInvoicesViaMeteringV1(customerId);
    if (viaMetering != null) {
      return {
        ok: true,
        items: viaMetering,
        usdMicros: unbilledInvoiceDebtFromItems(viaMetering, customerId),
      };
    }
  }

  try {
    const client = getHostedAdminClient();
    const listed = await client.billing.invoices.list({
      customers: [customerId],
      page: 1,
      pageSize: 50,
      order: "DESC",
      orderBy: "createdAt",
    });
    const items = listed?.items ?? [];
    return {
      ok: true,
      items,
      usdMicros: unbilledInvoiceDebtFromItems(items, customerId),
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Amount already collected this cycle, netted out of the meter estimate
 * below so it does not double-count usage a customer already paid for
 * earlier in the same month as still owed.
 *
 * Owner cost rail (OM Stripe app): net OpenMeter `paid` invoices for this
 * customer from the same invoice list used for gathering debt.
 * Merchant Connect: net Stripe paid invoices + Checkout PaymentIntents only
 * (do not also sum OM paid — settlement's Stripe invoice is the same money).
 *
 * Dynamically imported Stripe path: merchant-profiles/billing-history.ts imports this module
 * (for the billing-history "pending usage" row), so a static import here
 * would be circular. Never allowed to fail the whole debt read: any error
 * here just means no netting happens, not that debt can't be reported at all.
 */
async function alreadyCollectedThisCycleUsdMicros(input: {
  clientId: string;
  externalUserId: string;
  customerId?: string | null;
  invoiceItems?: InvoiceDebtRow[] | null;
  /** True when billing is the shared owner wallet (OM Stripe app). */
  ownerCostRail: boolean;
}): Promise<bigint> {
  if (input.ownerCostRail) {
    if (!input.customerId || !input.invoiceItems) {
      return 0n;
    }
    const cycle = calendarMonthBoundsUtc(new Date());
    return paidInvoiceTotalUsdMicrosSince(
      input.invoiceItems,
      input.customerId,
      new Date(cycle.start).getTime(),
    );
  }
  try {
    const { getMerchantPaidDebtThisCycleUsdMicros } = await import(
      "@/lib/merchant-profiles/billing-history"
    );
    return await getMerchantPaidDebtThisCycleUsdMicros({
      clientId: input.clientId,
      externalUserId: input.externalUserId,
    });
  } catch {
    return 0n;
  }
}

async function periodMeterDebtUsdMicros(subjects: string[]): Promise<bigint> {
  if (!isHostedAdminClientAvailable()) {
    return 0n;
  }
  const unique = [...new Set(subjects.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return 0n;
  }
  const cycle = calendarMonthBoundsUtc(new Date());
  try {
    const client = getHostedAdminClient();
    const result = await client.meters.query(NETWORK_FEE_USD_MICROS_METER, {
      windowSize: "MONTH",
      from: new Date(cycle.start),
      to: new Date(cycle.end),
      subject: unique,
    });
    let usedExact = 0;
    for (const row of result.data || []) {
      usedExact += meterRowValueToNumber(row.value);
    }
    return ceilExactUsdMicrosSum(usedExact);
  } catch {
    return 0n;
  }
}

async function resolveBillingCustomerAndSubjects(input: {
  clientId: string;
  externalUserId: string;
}): Promise<{
  customerId: string | null;
  meterSubjects: string[];
  ownerCostRail: boolean;
}> {
  const identity = await resolveOpenMeterBillingIdentity({
    clientId: input.clientId,
    externalUserId: input.externalUserId,
  });
  const client = getHostedAdminClient();

  const ownerUserId = ownerCostRailUserId(identity);
  if (ownerUserId) {
    const publicClientIds = await listOwnedPublicClientIds(ownerUserId);
    const ownerCustomer = await ensureOwnerCustomer(
      client,
      ownerUserId,
      publicClientIds,
    );
    return {
      customerId: ownerCustomer.id?.trim() || null,
      meterSubjects: buildOwnerMeterSubjects(ownerUserId, [
        identity.publicClientId,
        ...publicClientIds,
      ]),
      ownerCostRail: true,
    };
  }

  await ensureOpenMeterCustomer(client, identity.payerCustomerKey);
  const customer = await findOpenMeterCustomerByKey(
    client,
    identity.payerCustomerKey,
  );
  const meterSubjects = [
    identity.payerCustomerKey,
    ...(identity.legacyCompoundCustomerKey
      ? [identity.legacyCompoundCustomerKey]
      : []),
  ];
  return {
    customerId: customer?.id?.trim() || null,
    meterSubjects: [...new Set(meterSubjects)],
    ownerCostRail: false,
  };
}

async function meterEstimateDebtUsdMicros(input: {
  meterSubjects: string[];
  clientId: string;
  externalUserId: string;
  customerId?: string | null;
  invoiceItems?: InvoiceDebtRow[] | null;
  ownerCostRail: boolean;
}): Promise<bigint> {
  const [meter, discount, alreadyCollected] = await Promise.all([
    periodMeterDebtUsdMicros(input.meterSubjects),
    getPlanDiscountUsdMicros({
      clientId: input.clientId,
      externalUserId: input.externalUserId,
    }).catch(() => ({ totalUsdMicros: 0n, remainingUsdMicros: 0n })),
    alreadyCollectedThisCycleUsdMicros({
      clientId: input.clientId,
      externalUserId: input.externalUserId,
      customerId: input.customerId,
      invoiceItems: input.invoiceItems,
      ownerCostRail: input.ownerCostRail,
    }),
  ]);
  const includedTotal =
    discount.totalUsdMicros > 0n ? discount.totalUsdMicros : 0n;
  return netBillableMeterDebtUsdMicros({
    meterUsdMicros: meter,
    remainingIncludedUsdMicros: includedTotal + alreadyCollected,
  });
}

/** OpenMeter customer id for the billing identity (owner / merchant / rollup). */
export async function resolveBillingCustomerId(input: {
  clientId: string;
  externalUserId: string;
}): Promise<string | null> {
  if (!isHostedAdminClientAvailable()) {
    return null;
  }
  const clientId = input.clientId.trim();
  const externalUserId = input.externalUserId.trim();
  if (!clientId || !externalUserId) {
    return null;
  }
  const resolved = await resolveBillingCustomerAndSubjects({
    clientId,
    externalUserId,
  });
  return resolved.customerId;
}

/** Which read produced a debt figure — surfaced so integrators can tell. */
export type UnbilledDebtSource =
  | "gathering_invoice"
  | "meter_estimate"
  | "unavailable";

/** One debt figure and the rail it was read from. */
export type UnbilledDebtReading = {
  usdMicros: bigint;
  source: UnbilledDebtSource;
  /**
   * True when the figure came from the shared owner wallet (owner rollup),
   * not from this user's own billing. Not a debt of the individual user.
   */
  ownerCostRail: boolean;
};

/**
 * Unbilled debt for soft-negative gating. Invoice totals when the list
 * succeeds (including 0 when gathering is empty / only paid remain); else
 * period network-fee meter sum net of the included-plan grant and
 * already-collected Stripe money (paid invoices + Checkout top-ups).
 */
export async function getUnbilledDebtDetails(input: {
  clientId: string;
  externalUserId: string;
}): Promise<UnbilledDebtReading> {
  if (!isHostedAdminClientAvailable()) {
    return { usdMicros: 0n, source: "unavailable", ownerCostRail: false };
  }
  const clientId = input.clientId.trim();
  const externalUserId = input.externalUserId.trim();
  if (!clientId || !externalUserId) {
    return { usdMicros: 0n, source: "unavailable", ownerCostRail: false };
  }

  const { customerId, meterSubjects, ownerCostRail } =
    await resolveBillingCustomerAndSubjects({
      clientId,
      externalUserId,
    });

  if (customerId) {
    const looked = await lookupUnbilledInvoiceDebt(customerId);
    // A confirmed non-zero read is trusted only when invoiceDebtContribution
    // required customer.id === customerId for every counted row — so a non-
    // zero total means at least one invoice genuinely matched this customer.
    // A confident-looking $0 is NOT trusted on its own — Konnect's customer
    // filter on the invoice list has been observed to be silently ignored,
    // returning an unfiltered page that happens to contain none of this
    // customer's invoices. That's indistinguishable from a genuine zero from
    // this signal alone, so cross-check against the meter estimate below
    // rather than risk under-reporting debt (the unsafe direction for a
    // spend gate) on a false negative.
    if (looked.ok && looked.usdMicros > 0n) {
      return { usdMicros: looked.usdMicros, source: "gathering_invoice", ownerCostRail };
    }
    if (looked.ok) {
      const meterDebt = await meterEstimateDebtUsdMicros({
        meterSubjects,
        clientId,
        externalUserId,
        customerId,
        invoiceItems: looked.items,
        ownerCostRail,
      });
      // Both signals agree on zero: genuine, not a filter miss.
      if (meterDebt <= 0n) {
        return { usdMicros: 0n, source: "gathering_invoice", ownerCostRail };
      }
      return { usdMicros: meterDebt, source: "meter_estimate", ownerCostRail };
    }
  }

  return {
    usdMicros: await meterEstimateDebtUsdMicros({
      meterSubjects,
      clientId,
      externalUserId,
      customerId,
      ownerCostRail,
    }),
    source: "meter_estimate",
    ownerCostRail,
  };
}

export async function getUnbilledDebtUsdMicros(input: {
  clientId: string;
  externalUserId: string;
}): Promise<bigint> {
  return (await getUnbilledDebtDetails(input)).usdMicros;
}
