import { paymentsTabErrorMessage } from "@/lib/stripe/payments-tab-errors";
import type { BillingSettingsPatch } from "./billing-settings-form";
import type { InvoicePage, StripeStatus } from "./types";
import { LEAVING_PAGE } from "./useCardAction";

export const INVOICE_PAGE_SIZE = 10;

const SUPPLIER_GAP_LABELS: Record<string, string> = {
  country: "country",
  name: "legal name",
  tax_id: "tax id",
};

export function supplierGapLabels(gaps: string[]): string {
  return gaps.map((gap) => SUPPLIER_GAP_LABELS[gap] ?? gap).join(", ");
}

type ErrorBody = { error?: string; supplierGaps?: string[] };

function errorMessage(
  status: number,
  body: ErrorBody | null,
  fallback: string,
): string {
  // A server fault describes our setup, not something the owner can act on.
  if (status >= 500) return fallback;
  if (body?.supplierGaps?.length) {
    return `Your invoices need these details first: ${supplierGapLabels(body.supplierGaps)}.`;
  }
  // Some routes answer with a short code instead of a sentence.
  return paymentsTabErrorMessage(body?.error) ?? body?.error ?? fallback;
}

async function requestJson<T>(
  url: string,
  init: RequestInit | undefined,
  fallback: string,
): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => null)) as (T & ErrorBody) | null;
  if (!res.ok || !body) {
    throw new Error(errorMessage(res.status, body, fallback));
  }
  return body;
}

function jsonBody(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function stripeBillingUrl(appId: string): string {
  return `/api/v1/apps/${encodeURIComponent(appId)}/billing/stripe`;
}

/** Only allow redirect to Stripe-hosted Connect / Account Link / Dashboard URLs. */
export function redirectToStripeUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid Stripe URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid Stripe URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".stripe.com")) {
    throw new Error("Stripe URL must be on a Stripe host");
  }
  // Rebuild from validated host + URL-parser path/query (no open redirect).
  globalThis.location.assign(
    `https://${host}${parsed.pathname}${parsed.search}${parsed.hash}`,
  );
}

async function redirectFrom(
  url: string,
  init: RequestInit,
  fallback: string,
): Promise<typeof LEAVING_PAGE> {
  const body = await requestJson<{ url?: string }>(url, init, fallback);
  if (!body.url) throw new Error(fallback);
  redirectToStripeUrl(body.url);
  return LEAVING_PAGE;
}

export function startStripeSetup(appId: string, stripeLivemode: boolean) {
  return redirectFrom(
    `${stripeBillingUrl(appId)}/connect`,
    jsonBody("POST", { mode: "account_link", stripeLivemode }),
    "Could not start Stripe setup. Try again.",
  );
}

export function continueStripeSetup(appId: string) {
  return redirectFrom(
    `${stripeBillingUrl(appId)}/account-link`,
    { method: "POST" },
    "Could not reopen Stripe setup. Try again.",
  );
}

export function openStripeDashboard(appId: string) {
  return redirectFrom(
    `${stripeBillingUrl(appId)}/dashboard-link`,
    { method: "POST" },
    "Could not open Stripe. Try again.",
  );
}

export function fetchStripeStatus(appId: string): Promise<StripeStatus> {
  return requestJson(
    stripeBillingUrl(appId),
    undefined,
    "Could not load payment settings.",
  );
}

/** Save only the fields given. Answers with the app's full status. */
export function saveBillingSettings(
  appId: string,
  patch: BillingSettingsPatch,
): Promise<StripeStatus> {
  return requestJson(
    stripeBillingUrl(appId),
    jsonBody("PATCH", patch),
    "Could not save. Try again.",
  );
}

export async function disconnectStripe(appId: string): Promise<void> {
  await requestJson(
    stripeBillingUrl(appId),
    { method: "DELETE" },
    "Could not disconnect. Try again.",
  );
}

export function fetchInvoicePage(appId: string, page: number): Promise<InvoicePage> {
  return requestJson(
    `/api/v1/apps/${encodeURIComponent(appId)}/billing/invoices?page=${page}&pageSize=${INVOICE_PAGE_SIZE}`,
    undefined,
    "Could not load invoices.",
  );
}
