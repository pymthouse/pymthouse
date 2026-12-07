/**
 * A builder adding credit to their own account (docs/adr-app-tenants.md): their allocation as a
 * user of the platform default app. PymtHouse sells the credit, so the payment is collected on
 * the platform Stripe account, on its plane, and the webhook credits it through the prepaid saga
 * like any end user's payment.
 */
import { randomUUID } from "node:crypto";

import { loadAppBalanceBinding, loadAppLivemode, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import {
  builderAccountApp,
  ensureBuilderAccount,
  type BuilderAccountApp,
} from "@/lib/clearinghouse/builder-account";
import { prepaidPaymentMetadata } from "@/lib/clearinghouse/payment-routes";
import { getPublicOrigin } from "@/lib/oidc/issuer-urls";
import {
  assertTopUpAmount,
  createPlatformTopUpCheckout,
  platformStripeKey,
  type TopUpCheckoutResult,
} from "@/lib/stripe/topup-checkout";

export type BuilderTopUpErrorCode = "not_on_clearinghouse" | "plane_mismatch" | "account_suspended" | "unavailable";

const STATUS: Record<BuilderTopUpErrorCode, number> = {
  not_on_clearinghouse: 409,
  plane_mismatch: 409,
  account_suspended: 403,
  unavailable: 503,
};

/**
 * Builders' tokens and balances use the default app's plane; a top-up is paid on the platform
 * key's. They must be one plane, or the credit lands in a tenant the builder never spends from.
 */
export function topUpPlaneMatches(
  appLivemode: boolean | null,
  platform: { livemode: boolean } | null,
): platform is { livemode: boolean } {
  return platform !== null && appLivemode === platform.livemode;
}

/** Refused before Stripe is asked, so nothing is charged. */
export class BuilderTopUpError extends Error {
  readonly status: number;
  constructor(
    readonly code: BuilderTopUpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BuilderTopUpError";
    this.status = STATUS[code];
  }
}

export type BuilderTopUpDeps = {
  builderAccountApp: () => Promise<BuilderAccountApp | null>;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  /** The app's Stripe plane from its billing config (true: live), or null when it has none. */
  livemode: (appId: string) => Promise<boolean | null>;
  builderAccount: (app: BuilderAccountApp, userId: string) => Promise<boolean>;
  platformStripeKey: typeof platformStripeKey;
  routing: typeof prepaidPaymentMetadata;
  checkout: typeof createPlatformTopUpCheckout;
  origin: () => string;
};

export const defaultBuilderTopUpDeps: BuilderTopUpDeps = {
  builderAccountApp,
  loadBinding: loadAppBalanceBinding,
  livemode: loadAppLivemode,
  builderAccount: ensureBuilderAccount,
  platformStripeKey,
  routing: prepaidPaymentMetadata,
  checkout: createPlatformTopUpCheckout,
  origin: getPublicOrigin,
};

/**
 * A Checkout Session for the builder's own account. The account needs no activation check: the
 * platform default app may always provision its users (app-activation.ts). Refused while builders' accounts are not on
 * the clearinghouse (the platform default app is on OpenMeter): their credit is then the owner
 * wallet's, which this does not fund.
 */
export async function createBuilderTopUpCheckout(
  input: { userId: string; amountUsdMicros: bigint; idempotencyKey?: string },
  deps: BuilderTopUpDeps = defaultBuilderTopUpDeps,
): Promise<TopUpCheckoutResult> {
  const userId = input.userId.trim();
  if (!userId) throw new Error("userId is required");
  assertTopUpAmount(input.amountUsdMicros);
  const app = await deps.builderAccountApp();
  if (!app) throw new BuilderTopUpError("unavailable", "There is no platform default app for builders' accounts");
  const binding = await deps.loadBinding(app.developerAppId);
  if (binding?.authority !== "m4") {
    throw new BuilderTopUpError("not_on_clearinghouse", "Builder accounts are not on the clearinghouse yet");
  }
  const platform = deps.platformStripeKey();
  if (!platform) throw new BuilderTopUpError("unavailable", "Payments are not available right now");
  if (!topUpPlaneMatches(await deps.livemode(app.developerAppId), platform)) {
    throw new BuilderTopUpError("plane_mismatch", "The platform default app's Stripe plane is not the platform account's");
  }
  if (!(await deps.builderAccount(app, userId))) {
    throw new BuilderTopUpError("account_suspended", "This builder account is suspended");
  }
  const routing = await deps.routing({
    app: app.publicClientId,
    payer: { externalUserId: userId },
    livemode: platform.livemode,
    amountUsdMicros: input.amountUsdMicros,
  });
  const origin = deps.origin();
  // A caller's key is scoped to the builder, so it never replays another builder's session.
  const callerKey = input.idempotencyKey?.trim() || [input.amountUsdMicros, randomUUID()].join(":");
  return deps.checkout({
    apiKey: platform.apiKey,
    amountUsdMicros: input.amountUsdMicros,
    metadata: { client_id: app.publicClientId, external_user_id: userId, ...routing },
    successUrl: `${origin}/billing?topup=succeeded`,
    cancelUrl: `${origin}/billing`,
    idempotencyKey: `pymthouse-builder-topup:${userId}:${callerKey}`,
  });
}
