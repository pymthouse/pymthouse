"use client";

import type { Dispatch, SetStateAction } from "react";
import { planeLabel, planeSwitchConfirmMessage } from "./connect-status";
import { requestSetStripeLivemode } from "./requests";
import type {
  BusySetters,
  ConnectPlanes,
  ConnectPlaneSummary,
  StripeStatus,
} from "./types";

function PaymentsPlaneRow(props: Readonly<{
  livemode: boolean;
  plane: ConnectPlaneSummary | null;
  active: boolean;
}>) {
  const { livemode, plane, active } = props;
  let state: string;
  if (!plane) {
    state = "not set up";
  } else if (plane.ready) {
    state = "ready";
  } else {
    state = "onboarding incomplete";
  }
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="text-zinc-500">
        {planeLabel(livemode)}
        {active ? (
          <span className="ml-1.5 text-emerald-400">active</span>
        ) : null}
      </span>
      <span className="min-w-0 truncate text-right">
        {plane ? (
          <span className="font-mono text-zinc-400">
            {plane.stripeConnectedAccountId}
          </span>
        ) : null}
        <span
          className={`ml-2 ${plane?.ready ? "text-emerald-400" : "text-zinc-500"}`}
        >
          {state}
        </span>
      </span>
    </div>
  );
}

export default function PaymentsLivemodeToggle(props: Readonly<{
  appId: string;
  busy: boolean;
  stripeLivemode: boolean;
  billingMode: "owner_rollup" | "merchant";
  connectPlanes: ConnectPlanes;
  setters: BusySetters & {
    setStatus: Dispatch<SetStateAction<StripeStatus | null>>;
  };
}>) {
  const { appId, busy, stripeLivemode, billingMode, connectPlanes, setters } =
    props;
  const switchTo = (target: boolean) => {
    const targetPlane = target ? connectPlanes.live : connectPlanes.sandbox;
    if (
      !globalThis.confirm(
        planeSwitchConfirmMessage({ target, targetPlane, billingMode }),
      )
    ) {
      return;
    }
    void requestSetStripeLivemode({
      appId,
      stripeLivemode: target,
      setters,
    });
  };
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-zinc-200">Stripe platform</p>
          <p className="mt-0.5 text-xs text-zinc-500">
            Sandbox uses Stripe test mode — test cards, no real money. Each
            plane keeps its own onboarding, so you can switch back and forth.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy || stripeLivemode}
            className={`rounded-md px-3 py-1.5 text-xs font-medium ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              stripeLivemode
                ? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30"
                : "bg-white/5 text-zinc-400 ring-white/10 hover:bg-white/10"
            }`}
            onClick={() => switchTo(true)}
          >
            Live
          </button>
          <button
            type="button"
            disabled={busy || !stripeLivemode}
            className={`rounded-md px-3 py-1.5 text-xs font-medium ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              !stripeLivemode
                ? "bg-amber-500/15 text-amber-300 ring-amber-500/30"
                : "bg-white/5 text-zinc-400 ring-white/10 hover:bg-white/10"
            }`}
            onClick={() => switchTo(false)}
          >
            Sandbox
          </button>
        </div>
      </div>
      <div className="mt-2.5 space-y-1 border-t border-white/[0.06] pt-2">
        <PaymentsPlaneRow
          livemode
          plane={connectPlanes.live}
          active={stripeLivemode}
        />
        <PaymentsPlaneRow
          livemode={false}
          plane={connectPlanes.sandbox}
          active={!stripeLivemode}
        />
      </div>
      {!stripeLivemode ? (
        <p className="mt-2 text-xs text-amber-300/90">
          Sandbox mode: Connect onboarding and end-user charges use Stripe test
          mode. Owner network billing stays on the live platform.
        </p>
      ) : null}
    </div>
  );
}
