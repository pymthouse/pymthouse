"use client";

import { useState } from "react";
import ConfirmDialog from "./ConfirmDialog";
import { planeLabel } from "./connect-status";
import { disconnectStripe } from "./requests";
import { useCardAction } from "./useCardAction";

/** Rare and costly to undo, so a quiet link at the end of the page. */
export default function DisconnectStripe(props: Readonly<{
  appId: string;
  livemode: boolean;
  /** False when only an older OpenMeter link is left to remove. */
  hasAccount: boolean;
  onDisconnected: () => Promise<void>;
}>) {
  const { appId, livemode, hasAccount, onDisconnected } = props;
  const [open, setOpen] = useState(false);
  const { busy, error, run, clearError } = useCardAction();
  const mode = planeLabel(livemode);

  const close = () => {
    setOpen(false);
    clearError();
  };
  const confirm = async () => {
    if (await run(() => disconnectStripe(appId))) {
      close();
      await onDisconnected();
    }
  };

  return (
    <>
      <button
        type="button"
        className="text-xs text-zinc-500 underline-offset-2 transition-colors hover:text-red-300 hover:underline"
        onClick={() => setOpen(true)}
      >
        {hasAccount ? `Disconnect ${mode} Stripe account` : "Remove old billing link"}
      </button>
      {open ? (
        <ConfirmDialog
          title={
            hasAccount
              ? `Disconnect your ${mode} Stripe account?`
              : "Remove the old billing link?"
          }
          confirmLabel={hasAccount ? "Disconnect" : "Remove"}
          danger
          busy={busy}
          error={error}
          onConfirm={() => void confirm()}
          onCancel={close}
        >
          {hasAccount ? (
            <>
              <p>
                This app will stop taking {mode} payments. To connect again, you
                would have to repeat Stripe&apos;s setup.
              </p>
              <p className="mt-2">
                To change between Live and Sandbox, use the switch at the top
                instead. It keeps both accounts.
              </p>
            </>
          ) : (
            <p>
              This removes the app&apos;s older link between OpenMeter and Stripe. No{" "}
              {mode} Stripe account is connected to this app.
            </p>
          )}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
