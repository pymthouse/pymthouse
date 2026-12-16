import type { StripeStatus } from "./types";

/** Test fixture: an app that has not set up Stripe. */
export function statusFixture(partial: Partial<StripeStatus> = {}): StripeStatus {
  return {
    status: "disconnected",
    openmeterStripeAppId: null,
    openmeterBillingProfileId: null,
    defaultCurrency: "USD",
    connectedAt: null,
    ...partial,
  };
}
