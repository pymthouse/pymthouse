"use client";

import Link from "next/link";
import { formatBillingUtcDate } from "@/lib/billing-format";
import CardError from "./CardError";
import { summarizePayments, type PaymentsNextStep } from "./connect-status";
import { openStripeDashboard, supplierGapLabels } from "./requests";
import { CARD_CLASS, PRIMARY_BUTTON_CLASS } from "./styles";
import type { ActivationInfo, StripeStatus } from "./types";
import { useCardAction } from "./useCardAction";
import type { StripeSetupActions } from "./useStripeStatus";

const NEXT_STEP_LABEL: Record<PaymentsNextStep, string> = {
  set_up: "Set up payments",
  continue_setup: "Continue setup",
  let_users_pay: "Let my users pay",
  manage_in_stripe: "Manage in Stripe",
};

const TONE_DOT_CLASS = {
  ready: "bg-emerald-400",
  attention: "bg-amber-400",
  neutral: "bg-zinc-500",
};

/** Why new users can't join, and where to fix it. Nothing when they can. */
function ProvisioningBlock(props: Readonly<{
  activation: ActivationInfo;
  identitiesHref: string;
}>) {
  const { activation, identitiesHref } = props;
  if (activation.canProvisionEndUsers) return null;
  const capReached = activation.reason === "end_user_cap_reached";
  return (
    <p className="text-sm text-amber-300">
      {capReached
        ? "New users can't join: you've reached your user limit."
        : "New users can't join: your PymtHouse balance is empty."}{" "}
      <Link
        href={capReached ? identitiesHref : "/billing"}
        className="font-medium underline underline-offset-2"
      >
        {capReached ? "Manage users" : "Add credit"}
      </Link>
    </p>
  );
}

function StatusDetails({ status }: Readonly<{ status: StripeStatus }>) {
  const rows = [
    ["Stripe account", status.stripeConnectedAccountId],
    ["Payments", status.stripeChargesEnabled ? "On" : "Off"],
    ["Payouts", status.stripePayoutsEnabled ? "On" : "Off"],
    ["Setup method", status.stripeOnboardingMethod],
    [
      "Connected",
      status.connectedAt
        ? formatBillingUtcDate(status.connectedAt, { year: "numeric" })
        : null,
    ],
    ["OpenMeter billing profile", status.openmeterBillingProfileId],
  ].filter(([, value]) => Boolean(value));
  return (
    <details className="text-xs">
      <summary className="w-fit cursor-pointer text-zinc-500 hover:text-zinc-300">
        Details
      </summary>
      <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-zinc-500">{label}</dt>
            <dd className="break-all text-zinc-300">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** Where payments stand, and the one next step. */
export default function PaymentsStatusCard(props: Readonly<{
  appId: string;
  canManageBilling: boolean;
  status: StripeStatus;
  setup: StripeSetupActions;
  onLetUsersPay: () => void;
}>) {
  const { appId, canManageBilling, status, setup, onLetUsersPay } = props;
  const { busy, error, run } = useCardAction();
  const summary = summarizePayments(status);
  const identitiesHref = `/apps/${encodeURIComponent(appId)}/identities`;
  const supplier = [status.supplierName, status.supplierCountry].filter(Boolean);
  const gaps = status.supplierGaps ?? [];
  const { activation } = status;

  const nextStep: Record<PaymentsNextStep, () => void> = {
    set_up: () => void run(() => setup.startSetup(status.stripeLivemode === true)),
    continue_setup: () => void run(setup.continueSetup),
    let_users_pay: onLetUsersPay,
    manage_in_stripe: () => void run(() => openStripeDashboard(appId)),
  };

  return (
    <section className={CARD_CLASS}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <span
              aria-hidden
              className={`h-2 w-2 shrink-0 rounded-full ${TONE_DOT_CLASS[summary.tone]}`}
            />
            {summary.title}
          </h3>
          <p className="mt-1 text-sm text-zinc-400">{summary.detail}</p>
        </div>
        {canManageBilling ? (
          <button
            type="button"
            className={PRIMARY_BUTTON_CLASS}
            disabled={busy}
            onClick={nextStep[summary.nextStep]}
          >
            {NEXT_STEP_LABEL[summary.nextStep]}
          </button>
        ) : null}
      </div>

      <CardError message={error} />
      {activation ? (
        <ProvisioningBlock activation={activation} identitiesHref={identitiesHref} />
      ) : null}
      {status.stripeConnectedAccountId && gaps.length > 0 ? (
        <p className="text-sm text-amber-300">
          Your invoices are missing: {supplierGapLabels(gaps)}.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-zinc-500">
        {supplier.length > 0 ? (
          <span>
            Invoices from <span className="text-zinc-300">{supplier.join(", ")}</span>
          </span>
        ) : null}
        {activation ? (
          <Link href={identitiesHref} className="hover:text-emerald-400">
            <span className="tabular-nums text-zinc-300">
              {activation.appUserCount.toLocaleString("en-US")}
            </span>{" "}
            of {activation.endUserCap.toLocaleString("en-US")} users
          </Link>
        ) : null}
      </div>
      {status.stripeConnectedAccountId || status.openmeterBillingProfileId ? (
        <StatusDetails status={status} />
      ) : null}
    </section>
  );
}
