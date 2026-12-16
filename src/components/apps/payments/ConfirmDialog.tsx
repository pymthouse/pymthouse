"use client";

import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import CardError from "./CardError";
import {
  DANGER_BUTTON_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "./styles";

/** Modal confirmation. Render it to open it; unmount it to close it. */
export default function ConfirmDialog(props: Readonly<{
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}>) {
  const { title, children, confirmLabel, danger, busy, error, onConfirm, onCancel } =
    props;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    // Closing hands focus back to the button that opened it, but only while the
    // dialog is still in the page, so this must be a layout effect.
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      className="m-auto w-full max-w-md rounded-xl border border-white/10 bg-zinc-900 p-5 text-zinc-300 backdrop:bg-black/60"
    >
      <h3 id={titleId} className="text-base font-semibold text-zinc-100">
        {title}
      </h3>
      <div className="mt-3 text-sm">{children}</div>
      <div className="mt-3">
        <CardError message={error} />
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          className={SECONDARY_BUTTON_CLASS}
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className={danger ? DANGER_BUTTON_CLASS : PRIMARY_BUTTON_CLASS}
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
