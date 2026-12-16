"use client";

import { previewOverageCeiling } from "@/lib/billing/billing-state";
import { sanitizeUsdCentsInput } from "@/lib/format-usd-micros";
import { thresholdMicrosForPreview } from "./billing-settings-form";
import { BUTTON_CLASS } from "./styles";

export default function PaymentsProgressiveBillingForm(props: Readonly<{
  canManageBilling: boolean;
  busy: boolean;
  progressiveBilling: boolean;
  thresholdDisplay: string;
  settingsSaved: string | null;
  setProgressiveBilling: (v: boolean) => void;
  setThresholdDisplay: (v: string) => void;
  setSettingsSaved: (v: string | null) => void;
  onSave: () => void;
}>) {
  const {
    canManageBilling,
    busy,
    progressiveBilling,
    thresholdDisplay,
    settingsSaved,
    setProgressiveBilling,
    setThresholdDisplay,
    setSettingsSaved,
    onSave,
  } = props;
  const preview = previewOverageCeiling(
    thresholdMicrosForPreview(thresholdDisplay),
  );
  return (
    <div className="rounded-lg border border-white/[0.06] p-4 space-y-3">
      <div>
        <h3 className="text-base font-semibold text-zinc-100">Overage limit</h3>
        <p className="mt-1 text-xs text-zinc-500">
          How much unbilled usage an end user may run up once their credits are
          gone. Usage past credits is invoiced automatically; settlement
          (merchant Connect) or the OpenMeter Stripe app (owner) collects
          asynchronously, and this limit is the headroom that keeps requests
          flowing meanwhile.
        </p>
      </div>
      <label className="flex items-start gap-2 text-sm text-zinc-200">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={progressiveBilling}
          disabled={!canManageBilling || busy}
          onChange={(e) => {
            setProgressiveBilling(e.target.checked);
            setSettingsSaved(null);
          }}
        />
        <span>
          Enable progressive billing{/* */}
          <span className="block text-xs text-zinc-500">
            Synced to this app&apos;s OpenMeter billing profile.
          </span>
        </span>
      </label>
      <div>
        <label htmlFor="soft-negative" className="block text-xs text-zinc-500 mb-1">
          Overage limit (USD)
        </label>
        <div className="flex items-center gap-2">
          <span className="text-sm text-zinc-500">$</span>
          <input
            id="soft-negative"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 5.00 (blank = $2.00 default, 0 = no limit)"
            disabled={!canManageBilling || busy}
            value={thresholdDisplay}
            onChange={(e) => {
              setThresholdDisplay(sanitizeUsdCentsInput(e.target.value));
              setSettingsSaved(null);
            }}
            aria-invalid={preview.error != null}
            aria-describedby="overage-limit-preview"
            className="w-full rounded-md border border-white/10 bg-black/20 px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-green-bright/30 disabled:opacity-50"
          />
        </div>
      </div>
      <div id="overage-limit-preview" aria-live="polite" className="text-xs">
        {preview.error ? (
          <p className="text-amber-400">{preview.error}</p>
        ) : (
          <>
            <p className="text-zinc-300">{preview.summary}</p>
            <ul className="mt-1 space-y-0.5 text-zinc-500">
              {preview.bullets.map((bullet) => (
                <li key={bullet}>{bullet}</li>
              ))}
            </ul>
          </>
        )}
      </div>
      {canManageBilling && (
        <div className="flex items-center gap-3">
          <button
            type="button"
            className={BUTTON_CLASS}
            disabled={busy || preview.error != null}
            onClick={onSave}
          >
            Save invoicing settings
          </button>
          {settingsSaved ? (
            <span className="text-xs text-emerald-400">{settingsSaved}</span>
          ) : null}
        </div>
      )}
    </div>
  );
}
