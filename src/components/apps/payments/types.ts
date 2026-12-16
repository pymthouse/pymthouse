/** Who pays for usage: the app owner, or the app's own users. */
export type BillingMode = "owner_rollup" | "merchant";

export type ActivationInfo = {
  clientId: string;
  billingMode: BillingMode;
  connectReady: boolean;
  canProvisionEndUsers: boolean;
  canSellPaidPlans: boolean;
  reason: string | null;
  endUserCap: number;
  appUserCount: number;
};

export type ConnectPlaneSummary = {
  stripeConnectedAccountId: string;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  connectedAt: string | null;
  ready: boolean;
};

/** Onboarding parked per Stripe plane — null when that plane was never set up. */
export type ConnectPlanes = {
  live: ConnectPlaneSummary | null;
  sandbox: ConnectPlaneSummary | null;
};

export type StripeStatus = {
  status: string;
  billingReady?: boolean;
  connectPlanes?: ConnectPlanes | null;
  openmeterStripeAppId: string | null;
  openmeterBillingProfileId: string | null;
  defaultCurrency: string;
  connectedAt: string | null;
  progressiveBilling?: boolean;
  invoiceLeadUsdMicros?: string | null;
  softNegativeUsdMicros?: string | null;
  stripeConnectedAccountId?: string | null;
  stripeOnboardingMethod?: string | null;
  /** When false, Merchant Connect uses the sandbox platform. Defaults true. */
  stripeLivemode?: boolean;
  /** The live plane runs on a Stripe test key, so Live charges no real money. */
  liveUsesTestKey?: boolean;
  stripeChargesEnabled?: boolean;
  stripePayoutsEnabled?: boolean;
  stripeDetailsSubmitted?: boolean;
  applicationFeeBps?: number;
  connectPaymentsOnly?: boolean;
  billingMode?: BillingMode;
  endUserCap?: number;
  activation?: ActivationInfo | null;
  supplierCountry?: string | null;
  supplierName?: string | null;
  supplierGaps?: string[];
  supplierComplete?: boolean;
};

export type InvoiceRow = {
  id: string;
  number?: string;
  status: string;
  currency: string;
  totalAmount: string;
  issuedAt?: string;
  customerKey?: string;
};

export type InvoicePage = {
  items: InvoiceRow[];
  totalCount: number;
};
