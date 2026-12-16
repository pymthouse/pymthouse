"use client";

import type { Dispatch, SetStateAction } from "react";
import SandboxGrantCheckout from "../SandboxGrantCheckout";
import {
  connectBadgeClass,
  connectBadgeLabel,
  connectUiFlags,
} from "./connect-status";
import PaymentsActivationCard from "./PaymentsActivationCard";
import PaymentsBillingModeForm from "./PaymentsBillingModeForm";
import PaymentsConnectActions from "./PaymentsConnectActions";
import PaymentsInvoicesList from "./PaymentsInvoicesList";
import PaymentsLivemodeToggle from "./PaymentsLivemodeToggle";
import PaymentsProgressiveBillingForm from "./PaymentsProgressiveBillingForm";
import PaymentsStatusDetails from "./PaymentsStatusDetails";
import { requestSaveBillingSettings } from "./requests";
import type { ConnectPlanes, InvoiceRow, StripeStatus } from "./types";

export default function PaymentsTabLoaded(props: Readonly<{
  appId: string;
  canManageBilling: boolean;
  status: StripeStatus | null;
  invoices: InvoiceRow[];
  error: string | null;
  busy: boolean;
  progressiveBilling: boolean;
  thresholdDisplay: string;
  billingMode: "owner_rollup" | "merchant";
  settingsSaved: string | null;
  setBusy: (v: boolean) => void;
  setError: (v: string | null) => void;
  setStatus: Dispatch<SetStateAction<StripeStatus | null>>;
  setSettingsSaved: (v: string | null) => void;
  setBillingMode: (v: "owner_rollup" | "merchant") => void;
  setProgressiveBilling: (v: boolean) => void;
  setThresholdDisplay: (v: string) => void;
  reload: () => Promise<void>;
}>) {
  const {
    appId,
    canManageBilling,
    status,
    invoices,
    error,
    busy,
    progressiveBilling,
    thresholdDisplay,
    billingMode,
    settingsSaved,
    setBusy,
    setError,
    setStatus,
    setSettingsSaved,
    setBillingMode,
    setProgressiveBilling,
    setThresholdDisplay,
    reload,
  } = props;

  const flags = connectUiFlags(status);
  const busySetters = { setBusy, setError };
  const stripeLivemode = status?.stripeLivemode === true;
  const connectPlanes: ConnectPlanes = {
    live: status?.connectPlanes?.live ?? null,
    sandbox: status?.connectPlanes?.sandbox ?? null,
  };
  const connectReadyForMerchant = flags.merchantReady;
  const save = () =>
    void requestSaveBillingSettings({
      appId,
      progressiveBilling,
      thresholdDisplay,
      billingMode,
      setters: { setBusy, setError, setSettingsSaved, setStatus },
    });
  const showDetails =
    flags.hasAccount || flags.hasLegacyOmLink || Boolean(status?.connectedAt);

  return (
    <div className="space-y-6">
      {status?.activation && (
        <PaymentsActivationCard activation={status.activation} appId={appId} />
      )}

      <div className="rounded-lg border border-white/[0.06] p-4 space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-zinc-100">Merchant Stripe Connect</h3>
            <p className="text-sm text-zinc-500">
              Collect from your end users on a Stripe Connected Account (Plane B).
              OpenMeter Stripe billing (Plane A) meters usage and invoices you for
              network cost separately. Complete Stripe-hosted onboarding (Account Links)
              to create and verify your Connected Account.
            </p>
          </div>
          <span
            className={`text-xs font-medium px-2 py-1 rounded ${connectBadgeClass(flags)}`}
          >
            {connectBadgeLabel(flags, status?.status)}
          </span>
        </div>

        {showDetails && <PaymentsStatusDetails status={status} />}

        {canManageBilling && (
          <PaymentsLivemodeToggle
            appId={appId}
            busy={busy}
            stripeLivemode={stripeLivemode}
            // Persisted mode, not the unsaved radio selection — the warning is
            // about what this app actually bills on today.
            billingMode={
              status?.billingMode === "merchant" ? "merchant" : "owner_rollup"
            }
            connectPlanes={connectPlanes}
            setters={{ setBusy, setError, setStatus }}
          />
        )}

        {canManageBilling && status?.stripeLivemode === false && <SandboxGrantCheckout appId={appId} />}

        {canManageBilling && (
          <PaymentsConnectActions
            appId={appId}
            busy={busy}
            flags={flags}
            busySetters={busySetters}
            reload={reload}
            stripeLivemode={stripeLivemode}
          />
        )}

        {canManageBilling && (
          <PaymentsBillingModeForm
            busy={busy}
            billingMode={billingMode}
            connectReadyForMerchant={connectReadyForMerchant}
            settingsSaved={settingsSaved}
            setBillingMode={setBillingMode}
            onSave={save}
          />
        )}
      </div>

      {flags.merchantReady && (
        <PaymentsProgressiveBillingForm
          canManageBilling={canManageBilling}
          busy={busy}
          progressiveBilling={progressiveBilling}
          thresholdDisplay={thresholdDisplay}
          settingsSaved={settingsSaved}
          setProgressiveBilling={setProgressiveBilling}
          setThresholdDisplay={setThresholdDisplay}
          setSettingsSaved={setSettingsSaved}
          onSave={save}
        />
      )}

      <div className="rounded-lg border border-white/[0.06] p-4 space-y-3">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">Customer invoices</h3>
          <p className="mt-1 text-xs text-zinc-500">
            End users billed through this app&apos;s Stripe Connect account. Platform invoices
            for your developer prepaid wallet are on{" "}
            <a href="/billing" className="text-emerald-400 hover:text-emerald-300">
              Billing
            </a>
            {"."}
          </p>
        </div>
        <PaymentsInvoicesList invoices={invoices} />
      </div>

      {error && <p className="text-sm text-rose-400">{error}</p>}
    </div>
  );
}
