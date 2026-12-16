"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { paymentsTabErrorMessage } from "@/lib/stripe/payments-tab-errors";
import { savedBillingMode, type WhoPaysForm } from "./billing-settings-form";
import CardError from "./CardError";
import { connectUiFlags } from "./connect-status";
import DisconnectStripe from "./DisconnectStripe";
import InvoicesCard from "./InvoicesCard";
import ModeSwitch from "./ModeSwitch";
import OverageCard from "./OverageCard";
import PaymentsStatusCard from "./PaymentsStatusCard";
import { fetchStripeStatus } from "./requests";
import SandboxStrip from "./SandboxStrip";
import { SECONDARY_BUTTON_CLASS } from "./styles";
import type { StripeStatus } from "./types";
import WhoPaysCard from "./WhoPaysCard";

type Props = Readonly<{ appId: string; canManageBilling: boolean }>;

/** Why Stripe sent the owner back here, when it sent them back with an error. */
function returnErrorFromUrl(): string | null {
  const code = new URLSearchParams(globalThis.location.search).get("error");
  if (!code) return null;
  return (
    paymentsTabErrorMessage(code) ?? "Stripe Connect returned an error. Try again."
  );
}

export default function PaymentsTab({ appId, canManageBilling }: Props) {
  const [status, setStatus] = useState<StripeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [returnError, setReturnError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setStatus(await fetchStripeStatus(appId));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [appId]);

  useEffect(() => {
    setReturnError(returnErrorFromUrl());
    void load();
  }, [load]);

  if (loadError) {
    return (
      <div className="space-y-3">
        <CardError message={loadError} />
        <button
          type="button"
          className={SECONDARY_BUTTON_CLASS}
          onClick={() => void load()}
        >
          Try again
        </button>
      </div>
    );
  }
  if (!status) {
    return <p className="text-sm text-zinc-500">Loading payments…</p>;
  }
  return (
    <PaymentsPage
      appId={appId}
      canManageBilling={canManageBilling}
      status={status}
      returnError={returnError}
      onStatus={setStatus}
      reload={load}
    />
  );
}

export function PaymentsPage(props: Props & Readonly<{
  status: StripeStatus;
  returnError: string | null;
  onStatus: (status: StripeStatus) => void;
  reload: () => Promise<void>;
}>) {
  const { appId, canManageBilling, status, returnError, onStatus, reload } = props;
  const [whoPays, setWhoPays] = useState<WhoPaysForm>(() => ({
    billingMode: savedBillingMode(status),
    taxId: "",
  }));
  const usersPayRef = useRef<HTMLInputElement>(null);
  const flags = connectUiFlags(status);
  const livemode = status.stripeLivemode === true;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-zinc-100">Payments</h2>
        <div className="flex items-center gap-2">
          {livemode && status.liveUsesTestKey ? (
            <span
              className="rounded bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-300"
              title="This server's live key is a Stripe test key, so your users are not charged real money."
            >
              Test key
            </span>
          ) : null}
          {canManageBilling ? (
            <ModeSwitch appId={appId} status={status} onStatus={onStatus} />
          ) : (
            <span className="text-xs text-zinc-400">
              {livemode ? "Live" : "Sandbox"} mode
            </span>
          )}
        </div>
      </div>

      <CardError message={returnError} />
      {livemode ? null : (
        <SandboxStrip appId={appId} canManageBilling={canManageBilling} />
      )}

      <PaymentsStatusCard
        appId={appId}
        canManageBilling={canManageBilling}
        status={status}
        onLetUsersPay={() => {
          setWhoPays({ ...whoPays, billingMode: "merchant" });
          usersPayRef.current?.focus();
        }}
      />
      <WhoPaysCard
        appId={appId}
        canManageBilling={canManageBilling}
        status={status}
        form={whoPays}
        onFormChange={setWhoPays}
        onStatus={onStatus}
        usersPayRef={usersPayRef}
      />
      {flags.merchantReady ? (
        <OverageCard
          appId={appId}
          canManageBilling={canManageBilling}
          status={status}
          onStatus={onStatus}
        />
      ) : null}
      <InvoicesCard appId={appId} />
      {canManageBilling && flags.canDisconnect ? (
        <DisconnectStripe
          appId={appId}
          livemode={livemode}
          hasAccount={flags.hasAccount}
          onDisconnected={reload}
        />
      ) : null}
    </div>
  );
}
