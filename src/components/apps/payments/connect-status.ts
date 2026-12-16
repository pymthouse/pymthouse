import type { BillingMode, ConnectPlaneSummary, StripeStatus } from "./types";

export function connectUiFlags(status: StripeStatus) {
  const hasAccount = Boolean(status.stripeConnectedAccountId?.trim());
  // Match backend isMerchantAccountReady: charges + details submitted.
  const merchantReady =
    hasAccount &&
    Boolean(status.stripeChargesEnabled) &&
    Boolean(status.stripeDetailsSubmitted);
  const hasLegacyOmLink = Boolean(
    status.openmeterStripeAppId || status.openmeterBillingProfileId,
  );
  return {
    hasAccount,
    merchantReady,
    canDisconnect: hasAccount || hasLegacyOmLink,
  };
}

/** The one thing to do next on this page. */
export type PaymentsNextStep =
  | "set_up"
  | "continue_setup"
  | "let_users_pay"
  | "manage_in_stripe";

export type PaymentsSummary = {
  tone: "ready" | "attention" | "neutral";
  title: string;
  detail: string;
  nextStep: PaymentsNextStep;
};

/** Say in one sentence where payments stand, and what to do about it. */
export function summarizePayments(status: StripeStatus): PaymentsSummary {
  const flags = connectUiFlags(status);
  const usersPay = status.billingMode === "merchant";

  if (!flags.hasAccount) {
    return {
      tone: usersPay ? "attention" : "neutral",
      title: usersPay ? "Your users can't pay yet" : "You cover your users' usage",
      detail: usersPay
        ? "This app is set to charge its users, but has no Stripe account in this mode."
        : "To charge your users yourself, connect a Stripe account.",
      nextStep: "set_up",
    };
  }
  if (!flags.merchantReady) {
    return {
      tone: "attention",
      title: status.stripeDetailsSubmitted
        ? "Stripe hasn't enabled payments yet"
        : "Stripe setup isn't finished",
      detail: status.stripeDetailsSubmitted
        ? "Stripe may still be reviewing your details, or may need more from you."
        : "Stripe needs a few more details before you can take payments.",
      nextStep: "continue_setup",
    };
  }
  if (!usersPay) {
    return {
      tone: "neutral",
      title: "Stripe is ready, but you still cover usage",
      detail: "Choose “My users pay” to start charging your users.",
      nextStep: "let_users_pay",
    };
  }
  return {
    tone: "ready",
    title: "Your users pay you through Stripe",
    detail: status.stripePayoutsEnabled
      ? "Payments and payouts are on."
      : "Payments are on. Payouts to your bank are paused; check Stripe for what's missing.",
    nextStep: "manage_in_stripe",
  };
}

export function planeLabel(livemode: boolean): string {
  return livemode ? "Live" : "Sandbox";
}

/**
 * What switching between Live and Sandbox will do. Each mode keeps its own
 * Stripe account, so the real hazard is landing on one that cannot charge yet
 * while the app is set to charge its users.
 */
export function modeSwitchEffects(input: {
  target: boolean;
  targetPlane: ConnectPlaneSummary | null;
  billingMode: BillingMode;
  liveUsesTestKey: boolean;
}): string[] {
  const { target, targetPlane, billingMode } = input;
  const to = planeLabel(target);
  const usersPay = billingMode === "merchant";
  const ready = targetPlane?.ready === true;
  const effects: string[] = [];

  if (!target) {
    effects.push("Sandbox uses test cards. Your users are not charged real money.");
  } else if (input.liveUsesTestKey) {
    effects.push("This server's live key is a Stripe test key, so your users are not charged real money.");
  } else if (usersPay && ready) {
    effects.push("Your users will be charged real money straight away.");
  }

  if (ready) {
    effects.push(`Your ${to} Stripe account is ready to use.`);
  } else if (targetPlane) {
    effects.push(`Your ${to} Stripe account still needs its setup finished.`);
  } else {
    effects.push(`You have no ${to} Stripe account yet. You can set one up after switching.`);
  }
  if (usersPay && !ready) {
    effects.push("Your users can't buy paid plans until that setup is finished.");
  }
  effects.push(`Your ${planeLabel(!target)} account is kept for when you switch back.`);
  return effects;
}
