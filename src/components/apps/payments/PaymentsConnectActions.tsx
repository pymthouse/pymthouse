"use client";

import type { connectUiFlags } from "./connect-status";
import { postConnectRedirect, requestDisconnectStripe } from "./requests";
import type { BusySetters } from "./types";

export default function PaymentsConnectActions(props: Readonly<{
  appId: string;
  busy: boolean;
  flags: ReturnType<typeof connectUiFlags>;
  busySetters: BusySetters;
  reload: () => Promise<void>;
  stripeLivemode: boolean;
}>) {
  const { appId, busy, flags, busySetters, reload, stripeLivemode } = props;
  return (
    <div className="flex flex-wrap gap-2">
      {!flags.hasAccount && (
        <button
          type="button"
          className="rounded-md bg-emerald-500/15 px-3 py-2 text-sm text-emerald-300 disabled:opacity-50"
          disabled={busy}
          onClick={() =>
            void postConnectRedirect(
              `/api/v1/apps/${appId}/billing/stripe/connect`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  mode: "account_link",
                  stripeLivemode,
                }),
              },
              busySetters,
              "Connect failed",
            )
          }
        >
          Complete onboarding
        </button>
      )}
      {flags.pendingOnboarding && (
        <button
          type="button"
          className="rounded-md border border-white/10 px-3 py-2 text-sm text-zinc-200 transition-colors hover:border-emerald-500/40 hover:text-emerald-300 disabled:opacity-50"
          disabled={busy}
          onClick={() =>
            void postConnectRedirect(
              `/api/v1/apps/${appId}/billing/stripe/account-link`,
              { method: "POST" },
              busySetters,
              "Account Link failed",
            )
          }
        >
          Refresh Account Link
        </button>
      )}
      {flags.canDisconnect && (
        <button
          type="button"
          className="rounded-md border border-white/10 px-3 py-2 text-sm text-zinc-400 transition-colors hover:border-red-500/40 hover:text-red-300 disabled:opacity-50"
          disabled={busy}
          onClick={() =>
            void requestDisconnectStripe(
              appId,
              stripeLivemode,
              busySetters,
              reload,
            )
          }
        >
          Disconnect
        </button>
      )}
    </div>
  );
}
