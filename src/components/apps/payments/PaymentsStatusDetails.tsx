"use client";

import type { StripeStatus } from "./types";

export default function PaymentsStatusDetails({ status }: Readonly<{ status: StripeStatus | null }>) {
  return (
    <dl className="text-sm grid grid-cols-1 sm:grid-cols-2 gap-2">
      <div>
        <dt className="text-zinc-500">Connected account</dt>
        <dd className="font-mono text-xs break-all text-zinc-300">
          {status?.stripeConnectedAccountId ?? "—"}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">Stripe mode</dt>
        <dd className="text-zinc-300">
          {status?.stripeLivemode === false ? (
            <span className="text-amber-300">Sandbox (test charges only)</span>
          ) : (
            "Live"
          )}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">Onboarding</dt>
        <dd className="text-zinc-300">{status?.stripeOnboardingMethod ?? "—"}</dd>
      </div>
      <div>
        <dt className="text-zinc-500">Charges</dt>
        <dd className="text-zinc-300">
          {status?.stripeChargesEnabled ? "Enabled" : "Paused / pending"}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">Payouts</dt>
        <dd className="text-zinc-300">
          {status?.stripePayoutsEnabled ? "Enabled" : "Paused / pending"}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">Invoice supplier</dt>
        <dd className="text-zinc-300">
          {[status?.supplierName, status?.supplierCountry].filter(Boolean).join(" · ") ||
            "—"}
          {status?.supplierComplete === false ? (
            <span className="ml-1 text-amber-300">
              (incomplete
              {status.supplierGaps?.length
                ? `: ${status.supplierGaps.join(", ")}`
                : ""}
              )
            </span>
          ) : null}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">OM billing profile</dt>
        <dd className="font-mono text-xs break-all text-zinc-300">
          {status?.openmeterBillingProfileId ?? "—"}
        </dd>
      </div>
      <div>
        <dt className="text-zinc-500">Connected</dt>
        <dd className="text-zinc-300">{status?.connectedAt ?? "—"}</dd>
      </div>
    </dl>
  );
}
