import type { ConnectPlaneSummary, StripeStatus } from "./types";

export function connectUiFlags(status: StripeStatus | null) {
  const hasAccount = Boolean(status?.stripeConnectedAccountId?.trim());
  // Match backend isMerchantAccountReady: charges + details submitted.
  const merchantReady =
    hasAccount &&
    Boolean(status?.stripeChargesEnabled) &&
    Boolean(status?.stripeDetailsSubmitted);
  const pendingOnboarding = hasAccount && !merchantReady;
  const hasLegacyOmLink = Boolean(
    status?.openmeterStripeAppId || status?.openmeterBillingProfileId,
  );
  return {
    hasAccount,
    merchantReady,
    pendingOnboarding,
    hasLegacyOmLink,
    canDisconnect: hasAccount || hasLegacyOmLink,
  };
}

export function connectBadgeClass(flags: ReturnType<typeof connectUiFlags>): string {
  if (flags.merchantReady) return "bg-emerald-500/15 text-emerald-300";
  if (flags.pendingOnboarding) return "bg-amber-500/15 text-amber-300";
  return "bg-white/10 text-zinc-400";
}

export function connectBadgeLabel(
  flags: ReturnType<typeof connectUiFlags>,
  fallbackStatus: string | undefined,
): string {
  if (flags.hasAccount) {
    return flags.merchantReady ? "connected" : "pending";
  }
  if (flags.hasLegacyOmLink) {
    return "needs merchant connect";
  }
  return fallbackStatus ?? "disconnected";
}

export function planeLabel(livemode: boolean): string {
  return livemode ? "Live" : "Sandbox";
}

/**
 * Spell out what a plane switch costs before it happens. Each plane keeps its
 * own onboarding, so the only real hazard is landing on a plane that cannot
 * charge yet while the app is set to bill end users itself.
 */
export function planeSwitchConfirmMessage(input: {
  target: boolean;
  targetPlane: ConnectPlaneSummary | null;
  billingMode: "owner_rollup" | "merchant";
}): string {
  const to = planeLabel(input.target);
  const from = planeLabel(!input.target);
  const lines = [`Switch this app's Stripe platform from ${from} to ${to}?`, ""];
  if (input.targetPlane?.ready) {
    lines.push(
      `${to} onboarding is already complete (${input.targetPlane.stripeConnectedAccountId}), so it will start collecting immediately.`,
    );
  } else if (input.targetPlane) {
    lines.push(
      `${to} has an account (${input.targetPlane.stripeConnectedAccountId}) that has not finished onboarding. You will need to complete it before charges work.`,
    );
  } else {
    lines.push(
      `${to} has no Connected Account yet — you will need to complete onboarding on that plane.`,
    );
  }
  if (input.billingMode === "merchant" && !input.targetPlane?.ready) {
    lines.push(
      "",
      "This app bills end users directly (merchant mode), so paid-plan checkout will be blocked until onboarding finishes.",
    );
  }
  lines.push(
    "",
    `Your ${from} onboarding is kept and restored if you switch back.`,
  );
  return lines.join("\n");
}
