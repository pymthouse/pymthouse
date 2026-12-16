"use client";

import { useState } from "react";
import { savedBillingMode } from "./billing-settings-form";
import ConfirmDialog from "./ConfirmDialog";
import { modeSwitchEffects, planeLabel } from "./connect-status";
import { saveBillingSettings } from "./requests";
import type { StripeStatus } from "./types";
import { useCardAction } from "./useCardAction";

const SELECTED_CLASS = {
  live: "bg-emerald-500/20 text-emerald-300",
  sandbox: "bg-amber-500/20 text-amber-300",
};

/** Live or Sandbox, for the whole page. */
export default function ModeSwitch(props: Readonly<{
  appId: string;
  status: StripeStatus;
  onStatus: (status: StripeStatus) => void;
}>) {
  const { appId, status, onStatus } = props;
  const [target, setTarget] = useState<boolean | null>(null);
  const { busy, error, run, clearError } = useCardAction();
  const livemode = status.stripeLivemode === true;

  const close = () => {
    setTarget(null);
    clearError();
  };
  const confirm = async (stripeLivemode: boolean) => {
    const saved = await run(async () => {
      onStatus(await saveBillingSettings(appId, { stripeLivemode }));
    });
    if (saved) close();
  };

  return (
    <>
      <fieldset className="flex shrink-0 rounded-lg border border-white/10 p-0.5">
        <legend className="sr-only">Stripe mode</legend>
        {[true, false].map((option) => {
          const selected = option === livemode;
          const selectedClass = option ? SELECTED_CLASS.live : SELECTED_CLASS.sandbox;
          return (
            <button
              key={planeLabel(option)}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                if (!selected) setTarget(option);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                selected ? selectedClass : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {planeLabel(option)}
            </button>
          );
        })}
      </fieldset>
      {target === null ? null : (
        <ConfirmDialog
          title={`Switch to ${planeLabel(target)}?`}
          confirmLabel={`Switch to ${planeLabel(target)}`}
          busy={busy}
          error={error}
          onConfirm={() => void confirm(target)}
          onCancel={close}
        >
          <ul className="list-disc space-y-1.5 pl-4">
            {modeSwitchEffects({
              target,
              targetPlane:
                (target ? status.connectPlanes?.live : status.connectPlanes?.sandbox) ??
                null,
              billingMode: savedBillingMode(status),
              liveUsesTestKey: status.liveUsesTestKey === true,
            }).map((effect) => (
              <li key={effect}>{effect}</li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
    </>
  );
}
