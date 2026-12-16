"use client";

import type { RefObject } from "react";
import {
  needsTaxId,
  savedBillingMode,
  whoPaysChanges,
  type WhoPaysForm,
} from "./billing-settings-form";
import CardError from "./CardError";
import { connectUiFlags } from "./connect-status";
import { saveBillingSettings } from "./requests";
import {
  CARD_CLASS,
  CARD_TITLE_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "./styles";
import type { BillingMode, StripeStatus } from "./types";
import { useCardAction } from "./useCardAction";

const OPTIONS: { value: BillingMode; title: string; detail: string }[] = [
  {
    value: "owner_rollup",
    title: "I cover usage",
    detail: "Your users' usage comes out of your PymtHouse balance.",
  },
  {
    value: "merchant",
    title: "My users pay",
    detail:
      "Your users pay you through Stripe. The network cost still comes out of your balance.",
  },
];

export default function WhoPaysCard(props: Readonly<{
  appId: string;
  canManageBilling: boolean;
  status: StripeStatus;
  form: WhoPaysForm;
  onFormChange: (form: WhoPaysForm) => void;
  onStatus: (status: StripeStatus) => void;
  /** Focused when the status card sends the owner here. */
  usersPayRef: RefObject<HTMLInputElement | null>;
}>) {
  const {
    appId,
    canManageBilling,
    status,
    form,
    onFormChange,
    onStatus,
    usersPayRef,
  } = props;
  const { busy, error, run, clearError } = useCardAction();
  const { merchantReady } = connectUiFlags(status);
  const saved = savedBillingMode(status);
  const changes = whoPaysChanges(status, form);
  const askTaxId = form.billingMode === "merchant" && needsTaxId(status);

  const save = () => {
    if (!changes) return;
    void run(async () => {
      const next = await saveBillingSettings(appId, changes);
      onStatus(next);
      onFormChange({ billingMode: savedBillingMode(next), taxId: "" });
    });
  };
  const undo = () => {
    onFormChange({ billingMode: saved, taxId: "" });
    clearError();
  };

  return (
    <section className={CARD_CLASS}>
      <fieldset disabled={!canManageBilling || busy}>
        <legend className={CARD_TITLE_CLASS}>Who pays for usage</legend>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {OPTIONS.map((option) => {
            const unavailable =
              option.value === "merchant" && !merchantReady && saved !== "merchant";
            return (
              <label
                key={option.value}
                className="flex cursor-pointer items-start gap-3 rounded-lg border border-white/10 p-3 text-sm transition-colors hover:border-white/20 has-checked:border-emerald-500/40 has-checked:bg-emerald-500/10 has-disabled:cursor-not-allowed has-focus-visible:ring-1 has-focus-visible:ring-emerald-400"
              >
                <input
                  ref={option.value === "merchant" ? usersPayRef : undefined}
                  type="radio"
                  name="who-pays"
                  className="mt-0.5 accent-emerald-500"
                  checked={form.billingMode === option.value}
                  disabled={unavailable}
                  onChange={() => onFormChange({ ...form, billingMode: option.value })}
                />
                <span>
                  <span className="block font-medium text-zinc-100">{option.title}</span>
                  <span className="mt-0.5 block text-xs text-zinc-400">
                    {unavailable ? "Finish Stripe setup first." : option.detail}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {askTaxId ? (
          <label className="mt-3 block text-xs text-zinc-400">
            Tax id for your invoices
            <input
              type="text"
              className={`mt-1 ${INPUT_CLASS}`}
              placeholder="e.g. DE123456789"
              value={form.taxId}
              onChange={(event) => onFormChange({ ...form, taxId: event.target.value })}
            />
          </label>
        ) : null}
      </fieldset>

      {changes?.billingMode ? (
        <p className="text-xs text-zinc-400">
          This applies to new sessions, usually within a few minutes. Usage already
          recorded stays with whoever it was billed to.
        </p>
      ) : null}
      {changes && canManageBilling ? (
        <div className="flex gap-2">
          <button
            type="button"
            className={PRIMARY_BUTTON_CLASS}
            disabled={busy}
            onClick={save}
          >
            Save
          </button>
          <button
            type="button"
            className={SECONDARY_BUTTON_CLASS}
            disabled={busy}
            onClick={undo}
          >
            Cancel
          </button>
        </div>
      ) : null}
      <CardError message={error} />
    </section>
  );
}
