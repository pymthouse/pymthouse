import {
  usdCentsDisplayToMicros,
  usdMicrosToCentsDisplay,
} from "@/lib/format-usd-micros";
import type { BillingMode, StripeStatus } from "./types";

/** Fields this page may send to PATCH /billing/stripe. */
export type BillingSettingsPatch = {
  billingMode?: BillingMode;
  supplierTaxId?: string;
  progressiveBilling?: boolean;
  softNegativeUsdMicros?: string | null;
  stripeLivemode?: boolean;
};

export type WhoPaysForm = { billingMode: BillingMode; taxId: string };

export type OverageForm = { progressiveBilling: boolean; limitDisplay: string };

export function savedBillingMode(status: StripeStatus): BillingMode {
  return status.billingMode === "merchant" ? "merchant" : "owner_rollup";
}

export function overageFormFromStatus(status: StripeStatus): OverageForm {
  return {
    progressiveBilling: status.progressiveBilling ?? true,
    limitDisplay: status.softNegativeUsdMicros
      ? usdMicrosToCentsDisplay(status.softNegativeUsdMicros)
      : "",
  };
}

/** Whether Stripe has no tax id on file and invoices need one. */
export function needsTaxId(status: StripeStatus): boolean {
  return status.supplierGaps?.includes("tax_id") ?? false;
}

/** The "who pays" fields that differ from what is saved, or null when none do. */
export function whoPaysChanges(
  status: StripeStatus,
  form: WhoPaysForm,
): BillingSettingsPatch | null {
  const changes: BillingSettingsPatch = {};
  if (form.billingMode !== savedBillingMode(status)) {
    changes.billingMode = form.billingMode;
  }
  const taxId = form.taxId.trim();
  if (taxId && form.billingMode === "merchant" && needsTaxId(status)) {
    changes.supplierTaxId = taxId;
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

/** Blank means the default limit (null). An invalid amount is undefined. */
export function parseOverageLimit(display: string): string | null | undefined {
  const trimmed = display.trim();
  if (trimmed === "") return null;
  return usdCentsDisplayToMicros(trimmed) ?? undefined;
}

/** The overage fields that differ from what is saved, or null when none do. */
export function overageChanges(
  status: StripeStatus,
  form: OverageForm,
): BillingSettingsPatch | null {
  const saved = overageFormFromStatus(status);
  const changes: BillingSettingsPatch = {};
  if (form.progressiveBilling !== saved.progressiveBilling) {
    changes.progressiveBilling = form.progressiveBilling;
  }
  const limit = parseOverageLimit(form.limitDisplay);
  if (limit !== undefined && limit !== parseOverageLimit(saved.limitDisplay)) {
    changes.softNegativeUsdMicros = limit;
  }
  return Object.keys(changes).length > 0 ? changes : null;
}
