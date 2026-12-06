"use client";

import { useState, type FormEvent } from "react";

import { stripeCheckoutRedirectUrl } from "@/lib/openmeter/stripe-checkout-session";

const PRESETS = ["10", "25", "100"] as const;

/** Add credit to the builder's own account: opens Stripe Checkout (`POST /api/v1/me/credits/top-up`). */
export default function AddCreditForm() {
  const [amountUsd, setAmountUsd] = useState<string>("25");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function startCheckout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/me/credits/top-up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsd }),
      });
      const body = (await res.json().catch(() => ({}))) as { checkoutUrl?: string; error?: string };
      if (!res.ok) {
        throw new Error(body.error || "Could not start Stripe Checkout");
      }
      const checkoutUrl = stripeCheckoutRedirectUrl(body.checkoutUrl ?? "");
      if (!checkoutUrl) {
        throw new Error("Checkout URL missing or invalid");
      }
      window.location.assign(checkoutUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <form className="flex flex-col items-end gap-1" onSubmit={(event) => void startCheckout(event)}>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            className={`rounded-md border px-2.5 py-1.5 font-mono text-xs tabular-nums transition-colors ${
              amountUsd === preset
                ? "border-emerald-500/50 text-emerald-300"
                : "border-white/[0.08] text-zinc-400 hover:text-zinc-200"
            }`}
            onClick={() => setAmountUsd(preset)}
          >
            ${preset}
          </button>
        ))}
        <label className="flex items-center gap-1 text-xs text-zinc-500">
          <span>$</span>
          <input
            className="w-24 rounded-md border border-white/[0.08] bg-black/30 px-2 py-1.5 font-mono text-xs tabular-nums text-zinc-100"
            inputMode="decimal"
            aria-label="Amount in US dollars"
            value={amountUsd}
            onChange={(event) => setAmountUsd(event.target.value)}
          />
        </label>
        <button
          type="submit"
          className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
          disabled={busy}
        >
          {busy ? "Opening Stripe…" : "Add credit"}
        </button>
      </div>
      {error ? <p className="max-w-xs text-right text-xs text-red-400">{error}</p> : null}
    </form>
  );
}
