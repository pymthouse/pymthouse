/**
 * An app user's invoices and payments on the merchant's connected accounts: the
 * one the app uses now and those it used before.
 */
import { formatUsdMicrosForDisplay } from "@/lib/billing/pay-per-use-threshold";
import { getUnbilledDebtDetails } from "@/lib/billing/unbilled-debt";
import { calendarMonthBoundsUtc } from "@/lib/billing-utils";
import { isLegacyAutoTopUpPaymentIntentMetadata } from "@/lib/stripe/legacy-auto-topup";
import {
  resolveStripePlatformSecretKey,
  StripeRequestError,
} from "@/lib/stripe/connect-accounts";
import { firstFound } from "@/lib/first-found";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { listAppUserStripeAccounts, type AppUserStripeAccount } from "./customers";

/** Shape of a Stripe PaymentIntent/Invoice decline — same fields either way. */
type StripePaymentError = {
  code?: string | null;
  decline_code?: string | null;
  message?: string | null;
  type?: string | null;
};

type StripeConnectInvoice = {
  id?: string;
  number?: string | null;
  status?: string | null;
  currency?: string | null;
  total?: number | null;
  customer?: string | null;
  created?: number | null;
  period_start?: number | null;
  period_end?: number | null;
  hosted_invoice_url?: string | null;
  invoice_pdf?: string | null;
  /** Set only if finalization itself failed (rare — e.g. tax calculation). */
  last_finalization_error?: StripePaymentError | null;
  /** Expanded (see the `expand[]` param below) so a declined autopay attempt
   * is visible without a second Stripe round-trip per invoice. */
  payment_intent?: string | { last_payment_error?: StripePaymentError | null } | null;
};

type StripeConnectPaymentMethod = {
  id?: string;
  type?: string | null;
  card?: { brand?: string | null } | null;
  link?: { email?: string | null } | null;
};

type StripeConnectPaymentIntent = {
  id?: string;
  amount?: number | null;
  /** Captured amount; below `amount` when a capture was partial. */
  amount_received?: number | null;
  currency?: string | null;
  status?: string | null;
  customer?: string | null;
  created?: number | null;
  /** Set when this PI paid a Stripe Invoice — history should keep the invoice only. */
  invoice?: string | { id?: string | null } | null;
  metadata?: Record<string, unknown> | null;
  payment_method?: string | StripeConnectPaymentMethod | null;
  latest_charge?:
    | string
    | {
        id?: string;
        receipt_url?: string | null;
      }
    | null;
};

/** Unified merchant billing history row (Stripe invoice or auto top-up PI). */
export type MerchantBillingHistoryItem = {
  id: string;
  number?: string;
  status: string;
  currency: string;
  totalAmount: string;
  customerId?: string;
  issuedAt?: string;
  periodStart?: string;
  periodEnd?: string;
  externalInvoicingId?: string;
  invoiceType: "stripe_connect" | "auto_topup" | "payment" | "pending_usage";
  /** Card brand / LINK when this invoice was paid off-session. */
  paymentMethodBrand?: string | null;
  /**
   * Friendly reason the most recent automatic charge attempt on this
   * invoice failed ("Your card was declined for insufficient funds."), or
   * null when the invoice has no failed attempt on record. Distinct from
   * `status`, which stays `"open"` while Stripe keeps retrying — this is
   * what a customer needs to actually understand why.
   */
  paymentFailureMessage?: string | null;
};

/**
 * Friendly, non-technical reading of a Stripe decline. Deliberately coarse —
 * "we could not charge your payment method" covers the long tail — with a
 * handful of the most common, most actionable codes called out by name so a
 * customer with a fixable problem (an expired card, a thin balance) knows
 * what to go do about it instead of just retrying blind.
 */
const FRIENDLY_DECLINE_MESSAGES: Record<string, string> = {
  insufficient_funds: "Your card was declined for insufficient funds.",
  card_declined: "Your card was declined.",
  expired_card: "Your card has expired.",
  incorrect_cvc: "Your card's security code was incorrect.",
  processing_error: "There was an error processing your card. Please try again.",
  lost_card: "Your card was declined.",
  stolen_card: "Your card was declined.",
};

export function friendlyPaymentFailureMessage(
  error: StripePaymentError | null | undefined,
): string | null {
  if (!error) return null;
  const code = error.decline_code?.trim() || error.code?.trim();
  if (code && FRIENDLY_DECLINE_MESSAGES[code]) {
    return FRIENDLY_DECLINE_MESSAGES[code];
  }
  return "We could not charge your payment method.";
}

/** Human label for a Connect payment method (LINK, VISA, …). */
export function stripePaymentMethodBrandLabel(
  paymentMethod: StripeConnectPaymentMethod | string | null | undefined,
): string | null {
  if (!paymentMethod || typeof paymentMethod === "string") {
    return null;
  }
  const type = paymentMethod.type?.trim().toLowerCase() || "";
  if (type === "link" || paymentMethod.link) {
    return "LINK";
  }
  const cardBrand = paymentMethod.card?.brand?.trim();
  if (cardBrand) {
    return cardBrand.toUpperCase();
  }
  if (type) {
    return type.replaceAll("_", " ").toUpperCase();
  }
  return null;
}

function stripeSecretKey(livemode = true): string {
  return resolveStripePlatformSecretKey(livemode);
}

function invoiceDate(seconds: number | null | undefined): string | undefined {
  return typeof seconds === "number"
    ? new Date(seconds * 1_000).toISOString()
    : undefined;
}

/**
 * Stripe currencies with no minor unit (JPY, KRW, …): their smallest unit is
 * the major unit, so minor-unit amounts must not be divided by 100.
 *
 * UGX is excluded despite being zero-decimal in the ISO sense: Stripe
 * represents it with a hidden minor unit of 100 (10,000 UGX arrives as
 * `1000000`), so it formats as a two-decimal currency.
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

/** Stripe currencies with three minor digits per major unit (fils, baisa, …). */
const THREE_DECIMAL_CURRENCIES = new Set([
  "bhd",
  "jod",
  "kwd",
  "omr",
  "tnd",
]);

/** Decimal places a currency's minor units are divided by for display. */
function stripeCurrencyDecimals(currency: string | null | undefined): number {
  const code = (currency?.trim() || "").toLowerCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

/** Stripe minor-unit amount -> display string in the currency's own units. */
export function formatStripeMinorAmount(
  minorUnits: number,
  currency: string | null | undefined,
): string {
  const n = Number.isFinite(minorUnits) ? Math.trunc(minorUnits) : 0;
  const decimals = stripeCurrencyDecimals(currency);
  const scale = 10 ** decimals;
  return (n / scale).toFixed(decimals);
}

async function stripeConnectInvoiceRequest<T>(
  accountId: string,
  path: string,
  livemode = true,
): Promise<T> {
  const response = await fetch(`https://api.stripe.com${path}`, {
    headers: {
      Authorization: `Bearer ${stripeSecretKey(livemode)}`,
      "Stripe-Account": accountId,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json()) as T & {
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new StripeRequestError(
      `Stripe Connect invoice request failed (${response.status}): ${
        body.error?.message ?? "unknown error"
      }`,
      response.status,
    );
  }
  return body;
}

function mapMerchantInvoice(
  invoice: StripeConnectInvoice,
  paymentMethodBrand?: string | null,
): MerchantBillingHistoryItem | null {
  const id = invoice.id?.trim();
  if (!id) return null;
  const status = invoice.status?.trim() || "unknown";
  return {
    id,
    number: invoice.number?.trim() || undefined,
    status,
    currency: invoice.currency?.toUpperCase() || "USD",
    totalAmount: formatStripeMinorAmount(invoice.total ?? 0, invoice.currency),
    customerId: invoice.customer?.trim() || undefined,
    issuedAt: invoiceDate(invoice.created),
    periodStart: invoiceDate(invoice.period_start),
    periodEnd: invoiceDate(invoice.period_end),
    externalInvoicingId: id,
    invoiceType: "stripe_connect",
    paymentMethodBrand: paymentMethodBrand?.trim() || null,
    // Once paid or void the invoice is resolved — a PaymentIntent's
    // last_payment_error is a record of its most recent failed *attempt*,
    // which can predate a later attempt that succeeded, so surfacing it on
    // a paid/void invoice would misreport it as still failing.
    paymentFailureMessage:
      status === "paid" || status === "void" ? null : invoicePaymentFailureMessage(invoice),
  };
}

function invoicePaymentFailureMessage(invoice: StripeConnectInvoice): string | null {
  const fromFinalization = friendlyPaymentFailureMessage(invoice.last_finalization_error);
  if (fromFinalization) return fromFinalization;
  const pi = invoice.payment_intent;
  if (pi && typeof pi === "object") {
    return friendlyPaymentFailureMessage(pi.last_payment_error);
  }
  return null;
}

function mapLegacyAutoTopUpPaymentIntent(
  pi: StripeConnectPaymentIntent,
): MerchantBillingHistoryItem | null {
  const id = pi.id?.trim();
  if (!id?.startsWith("pi_")) return null;
  if (!isLegacyAutoTopUpPaymentIntentMetadata(pi.metadata)) return null;
  const status = pi.status?.trim() || "unknown";
  // History shows completed top-ups; failed/requires_action stay out of the list.
  if (status !== "succeeded") return null;
  // A succeeded intent shows what actually settled; `amount_received` is
  // below `amount` when a capture was partial. Same selection as the
  // ordinary payment mapper and the monthly debt netting.
  const amount = pi.amount_received ?? pi.amount ?? 0;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {
    id,
    number: "Auto top-up",
    status,
    currency: pi.currency?.toUpperCase() || "USD",
    totalAmount: formatStripeMinorAmount(amount, pi.currency),
    customerId: pi.customer?.trim() || undefined,
    issuedAt: invoiceDate(pi.created),
    externalInvoicingId: id,
    invoiceType: "auto_topup",
  };
}

/**
 * Merchant billing history includes Stripe invoices plus any succeeded
 * PaymentIntent on the Connect customer (legacy auto top-ups and ad-hoc
 * charges). One-time Dashboard/Checkout charges without invoice rows would
 * otherwise never appear.
 *
 * Invoice-backed PaymentIntents are omitted — the invoice row is the
 * canonical history entry (avoids duplicate billed amounts).
 */
function mapMerchantPaymentIntent(
  pi: StripeConnectPaymentIntent,
): MerchantBillingHistoryItem | null {
  if (paymentIntentInvoiceId(pi)) {
    return null;
  }
  const legacy = mapLegacyAutoTopUpPaymentIntent(pi);
  if (legacy) return legacy;
  const id = pi.id?.trim();
  if (!id?.startsWith("pi_")) return null;
  const status = pi.status?.trim() || "unknown";
  if (status !== "succeeded") return null;
  // A succeeded intent shows what actually settled; `amount_received` is
  // below `amount` when a capture was partial.
  const amount = pi.amount_received ?? pi.amount ?? 0;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {
    id,
    number: "Payment",
    status,
    currency: pi.currency?.toUpperCase() || "USD",
    totalAmount: formatStripeMinorAmount(amount, pi.currency),
    customerId: pi.customer?.trim() || undefined,
    issuedAt: invoiceDate(pi.created),
    externalInvoicingId: id,
    invoiceType: "payment",
  };
}

/** @internal Exported for unit tests. */
function paymentIntentInvoiceId(
  pi: StripeConnectPaymentIntent,
): string | null {
  const raw = pi.invoice;
  if (typeof raw === "string") {
    const id = raw.trim();
    return id.startsWith("in_") ? id : null;
  }
  if (raw && typeof raw === "object") {
    const id = raw.id?.trim();
    return id?.startsWith("in_") ? id : null;
  }
  return null;
}

/** @internal Exported for unit tests. */
export const __testMerchantConnectInvoices = {
  invoiceDate,
  mapMerchantInvoice,
  mapLegacyAutoTopUpPaymentIntent,
  mapMerchantPaymentIntent,
  paymentIntentInvoiceId,
  paymentBrandByInvoiceId,
  stripePaymentMethodBrandLabel,
  stripeConnectInvoiceRequest,
};

/** @internal Exported for unit tests. */
export const __testMapMerchantInvoice = mapMerchantInvoice;

const STRIPE_INVOICE_PAGE_LIMIT = 100;

/** Cap Stripe pagination so a pathological customer cannot loop forever. */
const MAX_MERCHANT_INVOICE_PAGES = 50;

async function listAllMerchantConnectInvoices(
  accountId: string,
  stripeCustomerId: string,
  livemode = true,
): Promise<StripeConnectInvoice[]> {
  const invoices: StripeConnectInvoice[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_MERCHANT_INVOICE_PAGES; page++) {
    const params = new URLSearchParams({
      customer: stripeCustomerId,
      limit: String(STRIPE_INVOICE_PAGE_LIMIT),
      "expand[]": "data.payment_intent",
    });
    if (startingAfter) {
      params.set("starting_after", startingAfter);
    }
    const result = await stripeConnectInvoiceRequest<{
      data?: StripeConnectInvoice[];
      has_more?: boolean;
    }>(accountId, `/v1/invoices?${params.toString()}`, livemode);
    const batch = result.data ?? [];
    invoices.push(...batch);
    if (!result.has_more || batch.length === 0) {
      break;
    }
    const lastId = batch.at(-1)?.id?.trim();
    if (!lastId) {
      break;
    }
    startingAfter = lastId;
  }
  return invoices;
}

async function listAllMerchantConnectPaymentIntents(
  accountId: string,
  stripeCustomerId: string,
  livemode = true,
): Promise<StripeConnectPaymentIntent[]> {
  const intents: StripeConnectPaymentIntent[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_MERCHANT_INVOICE_PAGES; page++) {
    const params = new URLSearchParams({
      customer: stripeCustomerId,
      limit: String(STRIPE_INVOICE_PAGE_LIMIT),
      "expand[]": "data.payment_method",
    });
    if (startingAfter) {
      params.set("starting_after", startingAfter);
    }
    const result = await stripeConnectInvoiceRequest<{
      data?: StripeConnectPaymentIntent[];
      has_more?: boolean;
    }>(accountId, `/v1/payment_intents?${params.toString()}`, livemode);
    const batch = result.data ?? [];
    intents.push(...batch);
    if (!result.has_more || batch.length === 0) {
      break;
    }
    const lastId = batch.at(-1)?.id?.trim();
    if (!lastId) {
      break;
    }
    startingAfter = lastId;
  }
  return intents;
}

/** invoice id → brand from the PI that settled it (LINK, VISA, …). */
function paymentBrandByInvoiceId(
  paymentIntents: StripeConnectPaymentIntent[],
): Map<string, string> {
  const brands = new Map<string, string>();
  for (const pi of paymentIntents) {
    if ((pi.status?.trim() || "") !== "succeeded") continue;
    const invoiceId = paymentIntentInvoiceId(pi);
    if (!invoiceId || brands.has(invoiceId)) continue;
    const brand = stripePaymentMethodBrandLabel(pi.payment_method);
    if (brand) {
      brands.set(invoiceId, brand);
    }
  }
  return brands;
}

function billingHistorySortKey(item: MerchantBillingHistoryItem): number {
  const iso = item.issuedAt?.trim();
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Everything Stripe has for the user, on every account. An account the app no
 * longer uses can have revoked our access, which must not hide the others —
 * but a former account that fails to read leaves a hole the surviving rows
 * cannot represent, so the read reports itself partial for callers that need
 * to know (e.g. the wallet ledger, which suppresses running balances).
 */
async function readStripeHistory(input: {
  clientId: string;
  externalUserId: string;
}): Promise<{
  invoices: StripeConnectInvoice[];
  paymentIntents: StripeConnectPaymentIntent[];
  /** True when a former account's invoices/PIs could not be read. */
  partial: boolean;
}> {
  const accounts = await listAppUserStripeAccounts(input);
  const histories = await Promise.all(
    accounts.map(async ({ accountId, stripeCustomerId, livemode, current }) => {
      try {
        const [invoices, paymentIntents] = await Promise.all([
          listAllMerchantConnectInvoices(accountId, stripeCustomerId, livemode),
          listAllMerchantConnectPaymentIntents(
            accountId,
            stripeCustomerId,
            livemode,
          ),
        ]);
        return { invoices, paymentIntents, failed: false };
      } catch (err) {
        if (current) {
          throw err;
        }
        console.warn(
          "billing history: an account the app used before could not be read",
          sanitizeForLog(accountId),
          err instanceof Error ? sanitizeForLog(err.message) : "",
        );
        return { invoices: [], paymentIntents: [], failed: true };
      }
    }),
  );
  return {
    invoices: histories.flatMap(({ invoices }) => invoices),
    paymentIntents: histories.flatMap(({ paymentIntents }) => paymentIntents),
    partial: histories.some((history) => history.failed),
  };
}

/**
 * List invoices + standalone succeeded PaymentIntents from the merchant's
 * connected accounts for one app user (newest first). Invoice-backed intents
 * are omitted so the same charge is not listed twice.
 * Merchant billing never reads OpenMeter owner-rollup invoices.
 */
export async function listMerchantConnectInvoicesForAppUser(input: {
  clientId: string;
  externalUserId: string;
  page: number;
  pageSize: number;
}): Promise<{
  items: MerchantBillingHistoryItem[];
  page: number;
  pageSize: number;
  totalCount: number;
  /**
   * True when a former account's rows could not be read, so the list is a
   * partial read. Consumers that compute running balances (the wallet
   * ledger) must suppress them rather than treat the list as complete.
   */
  partial: boolean;
}> {
  const offset = (input.page - 1) * input.pageSize;
  const {
    invoices: invoiceRows,
    paymentIntents: paymentIntentRows,
    partial,
  } = await readStripeHistory(input);
  const paidBrands = paymentBrandByInvoiceId(paymentIntentRows);
  const invoices = invoiceRows
    .map((invoice) => {
      const id = invoice.id?.trim();
      return mapMerchantInvoice(
        invoice,
        id ? paidBrands.get(id) ?? null : null,
      );
    })
    .filter((invoice): invoice is MerchantBillingHistoryItem => invoice !== null);
  const topUps = paymentIntentRows
    .map((pi) => mapMerchantPaymentIntent(pi))
    .filter((row): row is MerchantBillingHistoryItem => row !== null);
  const merged = [...invoices, ...topUps].sort(
    (a, b) => billingHistorySortKey(b) - billingHistorySortKey(a),
  );
  const items = merged.slice(offset, offset + input.pageSize);

  // Usage that has accrued but has not yet become a Stripe invoice object
  // (still gathering on OpenMeter, or mid-raise through settlement) would
  // otherwise be invisible here — this list only ever reflects Stripe's own
  // invoices/payment intents. Surface it as a synthetic row instead, so a
  // charge that has landed but not yet invoiced does not look like it never
  // happened. Skipped once a real Stripe invoice already carries the same
  // not-yet-final debt, so the amount is never shown twice; page 1 only,
  // since it reflects current state rather than a specific list entry.
  //
  // The synthetic row is only built from user-scoped debt: under owner rollup
  // the unbilled-debt read resolves the app owner's shared wallet, and its
  // balance is not this user's usage.
  if (input.page === 1) {
    const pending = await pendingUsageBillingHistoryItem(input, invoices);
    if (pending) {
      items.unshift(pending);
    }
  }

  return {
    items,
    page: input.page,
    pageSize: input.pageSize,
    totalCount: merged.length,
    partial,
  };
}

/** Stripe invoice statuses that still represent live, uncollected debt. */
const OPEN_STRIPE_INVOICE_STATUSES = new Set(["draft", "open"]);

/**
 * Whether a real Stripe invoice already carries the debt a synthetic
 * "pending usage" row would otherwise show — draft and open both still
 * represent live, uncollected debt, so either makes the synthetic row
 * redundant (and, once collected, `paid`/`void`/`uncollectible` should not
 * suppress it: any debt accrued *since* that invoice closed is genuinely new
 * and unrepresented).
 */
export function hasOpenOrDraftInvoice(
  invoices: Pick<MerchantBillingHistoryItem, "status">[],
): boolean {
  return invoices.some((invoice) => OPEN_STRIPE_INVOICE_STATUSES.has(invoice.status));
}

/** Pure mapping from an unbilled-debt read to the synthetic history row. */
export function buildPendingUsageBillingHistoryItem(
  usdMicros: bigint,
  now: Date = new Date(),
): MerchantBillingHistoryItem | null {
  if (usdMicros <= 0n) {
    return null;
  }
  return {
    id: "pending_usage",
    status: "pending",
    currency: "USD",
    totalAmount: formatUsdMicrosForDisplay(usdMicros.toString()),
    issuedAt: now.toISOString(),
    invoiceType: "pending_usage",
  };
}

async function pendingUsageBillingHistoryItem(
  input: { clientId: string; externalUserId: string },
  invoices: MerchantBillingHistoryItem[],
): Promise<MerchantBillingHistoryItem | null> {
  if (hasOpenOrDraftInvoice(invoices)) {
    return null;
  }
  const debt = await getUnbilledDebtDetails(input);
  // The shared owner wallet (owner rollup) is not this user's usage, so its
  // balance never becomes a pending row on their history.
  if (debt.ownerCostRail) {
    return null;
  }
  return buildPendingUsageBillingHistoryItem(debt.usdMicros);
}

/**
 * Sum of this Connect customer's `paid` Stripe invoices *and* standalone
 * succeeded PaymentIntents (Checkout top-ups) whose `created` timestamp
 * falls in the current UTC calendar month — used to net the calendar-month
 * meter estimate (see unbilled-debt.ts) down to genuinely unbilled usage.
 *
 * The meter estimate exists as a fallback for when Konnect's own invoice
 * list can't be trusted (its customer filter is unreliable), but it sums
 * *all* usage in the window regardless of whether some of it was already
 * paid earlier in the same cycle. Invoice-only netting missed the common
 * prepaid path: "Add credit" is a Checkout PaymentIntent, not a Stripe
 * invoice, so a customer who topped up mid-month still looked $N in debt
 * for the rest of the month. Invoice-backed PIs are omitted so the same
 * charge is not counted twice. Stripe's `customer=` filter, unlike
 * Konnect's, is not broken — the request is scoped to one Connect
 * customer and can be trusted directly.
 *
 * `sumPaidInvoiceCentsSince` is the invoice half: `paid` invoices created
 * at/after `cycleStartSeconds` (Stripe `created` is Unix seconds). Pure so
 * the cycle-boundary and status filtering can be tested without live
 * Stripe/DB access.
 */
export function sumPaidInvoiceCentsSince(
  invoices: Pick<
    StripeConnectInvoice,
    "status" | "created" | "total" | "currency"
  >[],
  cycleStartSeconds: number,
): number {
  let paidCents = 0;
  for (const invoice of invoices) {
    if ((invoice.status?.trim() || "") !== "paid") continue;
    if ((invoice.created ?? 0) < cycleStartSeconds) continue;
    // Only USD nets against USD debt. A non-USD total is a different unit, so
    // adding its cents overstates the payment (a JPY 10,000 invoice is not
    // $100) and can clear usage debt no USD payment actually covered.
    if ((invoice.currency?.trim() || "").toLowerCase() !== "usd") continue;
    paidCents += invoice.total ?? 0;
  }
  return paidCents;
}

/**
 * Sum, in cents, of succeeded standalone PaymentIntents created at/after
 * `cycleStartSeconds`. Invoice-backed intents are skipped — those cents
 * already live on the invoice row.
 */
export function sumSucceededStandalonePaymentCentsSince(
  intents: Pick<
    StripeConnectPaymentIntent,
    "status" | "created" | "amount" | "amount_received" | "invoice" | "currency"
  >[],
  cycleStartSeconds: number,
): number {
  let paidCents = 0;
  for (const intent of intents) {
    if ((intent.status?.trim() || "") !== "succeeded") continue;
    if ((intent.created ?? 0) < cycleStartSeconds) continue;
    if (paymentIntentInvoiceId(intent)) continue;
    // Only USD nets against USD debt; a non-USD amount is a different unit.
    if ((intent.currency?.trim() || "").toLowerCase() !== "usd") continue;
    // `amount` is what was authorized; `amount_received` is what actually
    // settled. A partial capture must not clear more debt than it paid.
    const amount = intent.amount_received ?? intent.amount ?? 0;
    if (!Number.isFinite(amount) || amount <= 0) continue;
    paidCents += amount;
  }
  return paidCents;
}

/** Cents -> USD micros without floating point: (cents * 1_000_000) / 100. */
export function centsToUsdMicros(cents: number): bigint {
  if (!Number.isFinite(cents) || cents <= 0) return 0n;
  return (BigInt(Math.round(cents)) * 1_000_000n) / 100n;
}

export async function getMerchantPaidDebtThisCycleUsdMicros(input: {
  clientId: string;
  externalUserId: string;
}): Promise<bigint> {
  const cycle = calendarMonthBoundsUtc(new Date());
  const cycleStartSeconds = Math.floor(new Date(cycle.start).getTime() / 1000);

  const { invoices, paymentIntents } = await readStripeHistory(input);
  return centsToUsdMicros(
    sumPaidInvoiceCentsSince(invoices, cycleStartSeconds) +
      sumSucceededStandalonePaymentCentsSince(paymentIntents, cycleStartSeconds),
  );
}

type InvoiceLinks = { hostedInvoiceUrl: string | null; invoicePdf: string | null };

/** The links, or null when the invoice is not this customer's. */
async function readInvoiceLinks(
  { accountId, livemode, stripeCustomerId }: AppUserStripeAccount,
  invoiceId: string,
): Promise<InvoiceLinks | null> {
  if (invoiceId.startsWith("pi_")) {
    const pi = await stripeConnectInvoiceRequest<StripeConnectPaymentIntent>(
      accountId,
      `/v1/payment_intents/${encodeURIComponent(invoiceId)}?expand[]=latest_charge`,
      livemode,
    );
    if (pi.customer !== stripeCustomerId) {
      return null;
    }
    if (!isLegacyAutoTopUpPaymentIntentMetadata(pi.metadata)) {
      return null;
    }
    const charge =
      pi.latest_charge && typeof pi.latest_charge === "object"
        ? pi.latest_charge
        : null;
    const receiptUrl = charge?.receipt_url?.trim() || null;
    return { hostedInvoiceUrl: receiptUrl, invoicePdf: null };
  }

  const invoice = await stripeConnectInvoiceRequest<StripeConnectInvoice>(
    accountId,
    `/v1/invoices/${encodeURIComponent(invoiceId)}`,
    livemode,
  );
  if (invoice.customer !== stripeCustomerId) {
    return null;
  }
  return {
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
    invoicePdf: invoice.invoice_pdf ?? null,
  };
}

/** Whether the account does not have it, or is a former one we lost access to. */
function isNotOnAccount(err: unknown, { current }: AppUserStripeAccount): boolean {
  return (
    err instanceof StripeRequestError &&
    (err.status === 404 || (err.status === 403 && !current))
  );
}

/**
 * Resolve hosted invoice / receipt links only after proving ownership. An id
 * does not say which account it is on, so ask each one the user has been on.
 */
export async function getMerchantConnectInvoiceLinksForAppUser(input: {
  clientId: string;
  externalUserId: string;
  invoiceId: string;
}): Promise<InvoiceLinks | null> {
  const invoiceId = input.invoiceId.trim();
  if (!invoiceId) {
    return null;
  }
  const accounts = await listAppUserStripeAccounts(input);
  const answers = accounts.map(async (account) => {
    try {
      return await readInvoiceLinks(account, invoiceId);
    } catch (err) {
      if (isNotOnAccount(err, account)) {
        return null;
      }
      throw err;
    }
  });
  return firstFound(answers);
}
