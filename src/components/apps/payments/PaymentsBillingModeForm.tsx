"use client";

import { BUTTON_CLASS } from "./styles";

const BILLING_MODE_OPTION_CLASS =
  "flex w-full max-w-md items-start gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-green-bright/30 disabled:cursor-not-allowed disabled:opacity-40";

export default function PaymentsBillingModeForm(props: Readonly<{
  busy: boolean;
  billingMode: "owner_rollup" | "merchant";
  connectReadyForMerchant: boolean;
  settingsSaved: string | null;
  setBillingMode: (v: "owner_rollup" | "merchant") => void;
  onSave: () => void;
}>) {
  const {
    busy,
    billingMode,
    connectReadyForMerchant,
    settingsSaved,
    setBillingMode,
    onSave,
  } = props;
  return (
    <div className="pt-2 border-t border-white/[0.06] space-y-3">
      <fieldset className="block text-sm" disabled={busy}>
        <legend className="text-zinc-500">Billing mode</legend>
        <div
          role="radiogroup"
          aria-label="Billing mode"
          className="mt-1.5 flex flex-col gap-2"
        >
          {(
            [
              {
                value: "owner_rollup" as const,
                title: "Owner roll-up",
                detail:
                  "End-user usage meters to your owner wallet; default for most apps",
                disabled: false,
              },
              {
                value: "merchant" as const,
                title: "Merchant",
                detail: connectReadyForMerchant
                  ? "Charges end users on your Connected Account; network cost still settles on your owner wallet"
                  : "Requires Stripe Connect to be ready",
                disabled: !connectReadyForMerchant,
              },
            ] as const
          ).map((option) => {
            const selected = billingMode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy || option.disabled}
                onClick={() => setBillingMode(option.value)}
                className={`${BILLING_MODE_OPTION_CLASS} ${
                  selected
                    ? "border-emerald-500/40 bg-emerald-500/10 text-zinc-100"
                    : "border-white/10 bg-zinc-950/60 text-zinc-300 hover:border-white/20 hover:bg-zinc-900/80"
                }`}
              >
                <span
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    selected
                      ? "border-emerald-400 bg-emerald-500/20"
                      : "border-zinc-600 bg-transparent"
                  }`}
                  aria-hidden
                >
                  {selected ? (
                    <span className="h-2 w-2 rounded-full bg-emerald-400" />
                  ) : null}
                </span>
                <span className="min-w-0">
                  <span className="block font-medium text-zinc-100">
                    {option.title}
                    {option.value === "owner_rollup" ? (
                      <span className="ml-1.5 text-xs font-normal text-zinc-500">
                        default
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-xs text-zinc-500">
                    {option.detail}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>
      <p className="text-xs text-zinc-500">
        Switching billing mode affects{" "}
        <span className="text-zinc-400">new</span> signer and M2M sessions only
        (after identity cache expiry, typically within a few minutes). Usage
        already ingested stays on the OpenMeter customer it was billed to;
        tokens already issued keep their current cost rail until they expire.
      </p>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className={BUTTON_CLASS}
          disabled={busy}
          onClick={onSave}
        >
          Save billing settings
        </button>
        {settingsSaved ? (
          <span className="text-xs text-emerald-400">{settingsSaved}</span>
        ) : null}
      </div>
    </div>
  );
}
