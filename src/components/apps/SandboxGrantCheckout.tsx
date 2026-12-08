"use client";

import { useRef, useState, type SubmitEvent } from "react";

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
    <form onSubmit={checkout} className="space-y-2 rounded-lg border border-white/10 p-3">
      <h4 className="text-sm font-medium">Fund sandbox grant</h4>
      <p className="text-xs text-zinc-400">
        The owner pays once through Stripe. Sandbox users can then draw on this grant when testing credit purchases.
      </p>
      <label className="block text-sm">
        <span>Amount in USD</span>
        <input type="number" min="1" max="10000" step="0.01" required disabled={busy}
          className="ml-2 w-24 rounded bg-white/10 px-2 py-1"
          value={amount} onChange={event => setAmount(event.target.value)} />
      </label>
      <button type="submit" disabled={busy} className="rounded bg-white/10 px-3 py-2 text-sm">
        {busy ? "Opening Stripe…" : "Continue to Stripe Checkout"}
      </button>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </form>
  );
}
