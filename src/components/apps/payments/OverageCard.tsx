"use client";

import { useState } from "react";
import { previewOverageCeiling } from "@/lib/billing/billing-state";
import { sanitizeUsdCentsInput } from "@/lib/format-usd-micros";
import {
  overageChanges,
  overageFormFromStatus,
  parseOverageLimit,
} from "./billing-settings-form";
import CardError from "./CardError";
import { saveBillingSettings } from "./requests";
import {
  CARD_CLASS,
  CARD_TITLE_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
} from "./styles";
import type { StripeStatus } from "./types";
import { useCardAction } from "./useCardAction";

/** How much a user may owe once their credit runs out. */
export default function OverageCard(props: Readonly<{
  appId: string;
  canManageBilling: boolean;
  status: StripeStatus;
  onStatus: (status: StripeStatus) => void;
}>) {
  const { appId, canManageBilling, status, onStatus } = props;
  const [form, setForm] = useState(() => overageFormFromStatus(status));
  const { busy, error, run } = useCardAction();
  const limit = parseOverageLimit(form.limitDisplay);
  const preview = previewOverageCeiling(limit ?? null);
  const previewError =
    limit === undefined ? "Enter a valid dollar amount." : preview.error;
  const changes = overageChanges(status, form);
  const disabled = !canManageBilling || busy;

  const save = () => {
    if (!changes) return;
    void run(async () => {
      const next = await saveBillingSettings(appId, changes);
      onStatus(next);
      setForm(overageFormFromStatus(next));
    });
  };

  return (
    <section className={CARD_CLASS}>
      <div>
        <h3 className={CARD_TITLE_CLASS}>Overage limit</h3>
        <p className="mt-1 text-xs text-zinc-400">
          How much a user can owe after their credit runs out, before they are paused.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-zinc-400">
          <span className="sr-only">Overage limit in USD</span>
          <span aria-hidden>$</span>
          <input
            type="text"
            inputMode="decimal"
            placeholder="2.00"
            disabled={disabled}
            value={form.limitDisplay}
            onChange={(event) =>
              setForm({
                ...form,
                limitDisplay: sanitizeUsdCentsInput(event.target.value),
              })
            }
            aria-invalid={previewError !== null}
            aria-describedby="overage-limit-preview"
            className={`max-w-28 ${INPUT_CLASS}`}
          />
        </label>
        <span className="text-xs text-zinc-500">
          Blank uses the $2.00 default. 0 means no limit.
        </span>
      </div>
      <div id="overage-limit-preview" aria-live="polite" className="text-xs">
        {previewError ? (
          <p className="text-amber-400">{previewError}</p>
        ) : (
          <p className="text-zinc-300">{preview.summary}</p>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm text-zinc-200">
        <input
          type="checkbox"
          className="accent-emerald-500"
          checked={form.progressiveBilling}
          disabled={disabled}
          onChange={(event) =>
            setForm({ ...form, progressiveBilling: event.target.checked })
          }
        />
        <span>Invoice users as they go, not only at the end of the cycle</span>
      </label>
      {previewError ? null : (
        <details className="text-xs text-zinc-500">
          <summary className="w-fit cursor-pointer hover:text-zinc-300">
            How this works
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-4">
            {preview.bullets.map((bullet) => (
              <li key={bullet}>{bullet}</li>
            ))}
          </ul>
        </details>
      )}
      {changes && canManageBilling ? (
        <button
          type="button"
          className={PRIMARY_BUTTON_CLASS}
          disabled={busy || previewError !== null}
          onClick={save}
        >
          Save
        </button>
      ) : null}
      <CardError message={error} />
    </section>
  );
}
