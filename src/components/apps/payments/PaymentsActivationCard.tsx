"use client";

import Link from "next/link";
import type { ActivationInfo } from "./types";

function CapabilityValue({ allowed }: Readonly<{ allowed: boolean }>) {
  return (
    <span
      className={`inline-flex items-center gap-1 text-sm ${
        allowed ? "text-emerald-400" : "text-zinc-400"
      }`}
    >
      <span aria-hidden>{allowed ? "✓" : "—"}</span>
      {allowed ? "Allowed" : "Blocked"}
    </span>
  );
}

/**
 * Activation status as a neutral definition grid (dark UI).
 * Warning styling is reserved for blocked cases that need an action.
 */
export default function PaymentsActivationCard({
  activation,
  appId,
}: Readonly<{ activation: ActivationInfo; appId: string }>) {
  const modeLabel =
    activation.billingMode === "merchant" ? "Merchant" : "Owner roll-up";
  const blocked = !activation.canProvisionEndUsers || !activation.canSellPaidPlans;
  const sellHint = activation.connectReady
    ? "Switch billing mode to merchant to unlock paid plan checkout."
    : "Connect Stripe and complete onboarding to sell paid plans.";
  const provisionHint =
    activation.reason === "end_user_cap_reached"
      ? "Active end-user cap reached — deactivate unused identities to free slots, switch to merchant mode, or contact support for a higher limit."
      : "Owner wallet has no spendable balance — top up credits to provision more users.";

  return (
    <section className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
      <h3 className="text-sm font-semibold text-zinc-200">Activation</h3>
      <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2.5 sm:grid-cols-2">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-xs text-zinc-500">Billing mode</dt>
          <dd className="text-sm text-zinc-200">{modeLabel}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-xs text-zinc-500">Active end users</dt>
          <dd className="font-mono text-sm tabular-nums text-zinc-200">
            <Link
              href={`/apps/${encodeURIComponent(appId)}/identities`}
              className="text-zinc-200 transition-colors hover:text-emerald-400"
              title="Manage identities"
            >
              {activation.appUserCount.toLocaleString("en-US")} /{" "}
              {activation.endUserCap.toLocaleString("en-US")}
            </Link>
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-xs text-zinc-500">Provision end users</dt>
          <dd>
            <CapabilityValue allowed={activation.canProvisionEndUsers} />
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-xs text-zinc-500">Sell paid plans</dt>
          <dd>
            <CapabilityValue allowed={activation.canSellPaidPlans} />
          </dd>
        </div>
      </dl>

      {blocked ? (
        <div className="mt-3 space-y-1.5 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2">
          {!activation.canProvisionEndUsers ? (
            <p className="text-xs text-amber-300">
              {provisionHint}{" "}
              {activation.reason === "end_user_cap_reached" ? (
                <Link
                  href={`/apps/${encodeURIComponent(appId)}/identities`}
                  className="font-medium text-amber-200 underline-offset-2 hover:underline"
                >
                  Open identities
                </Link>
              ) : null}
            </p>
          ) : null}
          {!activation.canSellPaidPlans ? (
            <p className="text-xs text-amber-300">{sellHint}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
