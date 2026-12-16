"use client";

import { useRef, useState, type SubmitEvent } from "react";
import CardError from "./CardError";
import { INPUT_CLASS, SECONDARY_BUTTON_CLASS } from "./styles";

export default function SandboxGrantCheckout({ appId }: Readonly<{ appId: string }>) {
  const [amount, setAmount] = useState("5.00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const attempt = useRef<{ amount: string; key: string } | null>(null);

  async function checkout(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    if (attempt.current?.amount !== amount) attempt.current = { amount, key: crypto.randomUUID() };
    try {
      const response = await fetch(`/api/v1/apps/${encodeURIComponent(appId)}/billing/sandbox-grant/top-up`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.current.key },
        body: JSON.stringify({ amountUsd: amount, cancelUrl: globalThis.location.href }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Checkout could not be started.");
      const url = new URL(result.checkoutUrl);
      if (url.origin !== "https://checkout.stripe.com") throw new Error("Invalid Stripe Checkout URL.");
      globalThis.location.assign(url.href);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Checkout could not be started.");
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <form onSubmit={checkout} className="space-y-2">
      <p className="text-xs text-zinc-400">
        Pay once with a test card. Your sandbox users can then draw on this credit
        when they test buying.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-zinc-400">
          Amount in USD
          <input
            type="number"
            min="1"
            max="10000"
            step="0.01"
            required
            disabled={busy}
            className={`mt-1 block max-w-28 ${INPUT_CLASS}`}
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
        <button type="submit" disabled={busy} className={SECONDARY_BUTTON_CLASS}>
          {busy ? "Opening Stripe…" : "Continue to Stripe"}
        </button>
      </div>
      <CardError message={error || null} />
    </form>
  );
}
