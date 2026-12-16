import {
  usdCentsDisplayToMicros,
  usdMicrosToCentsDisplay,
} from "@/lib/format-usd-micros";
import type { StripeStatus } from "./types";

export function applyStatusToForm(
  nextStatus: StripeStatus,
  set: {
    progressiveBilling: (v: boolean) => void;
    billingMode: (v: "owner_rollup" | "merchant") => void;
    thresholdDisplay: (v: string) => void;
  },
): void {
  set.progressiveBilling(nextStatus.progressiveBilling ?? true);
  set.billingMode(nextStatus.billingMode === "merchant" ? "merchant" : "owner_rollup");
  set.thresholdDisplay(
    nextStatus.softNegativeUsdMicros
      ? usdMicrosToCentsDisplay(nextStatus.softNegativeUsdMicros)
      : "",
  );
}

export function parseThresholdMicros(display: string): string | null {
  const trimmed = display.trim();
  if (trimmed === "") {
    return null;
  }
  const micros = usdCentsDisplayToMicros(trimmed);
  if (micros == null) {
    throw new Error("Overage limit must be a valid dollar amount");
  }
  return micros;
}

/** Preview-safe variant: a half-typed amount previews as the default, not a throw. */
export function thresholdMicrosForPreview(display: string): string | null {
  const trimmed = display.trim();
  if (trimmed === "") return null;
  return usdCentsDisplayToMicros(trimmed);
}
