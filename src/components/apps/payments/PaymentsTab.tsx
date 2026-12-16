"use client";

import { useCallback, useEffect, useState } from "react";
import { paymentsTabErrorMessage } from "@/lib/stripe/payments-tab-errors";
import { applyStatusToForm } from "./billing-settings-form";
import PaymentsTabLoaded from "./PaymentsTabLoaded";
import type { InvoiceRow, StripeStatus } from "./types";

type Props = {
  appId: string;
  canManageBilling: boolean;
};

export default function PaymentsTab({ appId, canManageBilling }: Readonly<Props>) {
  const [status, setStatus] = useState<StripeStatus | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progressiveBilling, setProgressiveBilling] = useState(true);
  const [thresholdDisplay, setThresholdDisplay] = useState("");
  const [billingMode, setBillingMode] = useState<"owner_rollup" | "merchant">(
    "owner_rollup",
  );
  const [settingsSaved, setSettingsSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statusRes, invoicesRes] = await Promise.all([
        fetch(`/api/v1/apps/${appId}/billing/stripe`),
        fetch(`/api/v1/apps/${appId}/billing/invoices?pageSize=10`),
      ]);
      if (!statusRes.ok) {
        throw new Error("Failed to load billing status");
      }
      const nextStatus = (await statusRes.json()) as StripeStatus;
      setStatus(nextStatus);
      applyStatusToForm(nextStatus, {
        progressiveBilling: setProgressiveBilling,
        billingMode: setBillingMode,
        thresholdDisplay: setThresholdDisplay,
      });
      if (invoicesRes.ok) {
        const body = await invoicesRes.json();
        setInvoices(body.items ?? []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [appId]);

  useEffect(() => {
    if (globalThis.window === undefined) {
      void load().catch(() => undefined);
      return;
    }
    const params = new URLSearchParams(globalThis.location.search);
    const errorCode = params.get("error");
    if (errorCode) {
      setError(
        paymentsTabErrorMessage(errorCode) ??
          "Stripe Connect returned an error. Try again.",
      );
    }
    // Single load: return-from-onboarding and initial mount share one fetch.
    void load().catch(() => undefined);
  }, [load]);

  if (loading) {
    return <p className="text-sm text-zinc-500">Loading payments…</p>;
  }

  return (
    <PaymentsTabLoaded
      appId={appId}
      canManageBilling={canManageBilling}
      status={status}
      invoices={invoices}
      error={error}
      busy={busy}
      progressiveBilling={progressiveBilling}
      thresholdDisplay={thresholdDisplay}
      billingMode={billingMode}
      settingsSaved={settingsSaved}
      setBusy={setBusy}
      setError={setError}
      setStatus={setStatus}
      setSettingsSaved={setSettingsSaved}
      setBillingMode={setBillingMode}
      setProgressiveBilling={setProgressiveBilling}
      setThresholdDisplay={setThresholdDisplay}
      reload={load}
    />
  );
}
