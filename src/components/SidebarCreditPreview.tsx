"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import type { BuilderAccountJson } from "@/lib/balance/builder-balance";
import type { SidebarGrantLine } from "@/lib/balance/owner-grant-view";
import { formatUsdMicrosSummary } from "@/lib/format-usd-micros";

type CreditPayload = {
  creditAllowance: {
    balanceUsdMicros: string;
    lifetimeGrantedUsdMicros: string;
    consumedUsdMicros: string;
    hasAccess: boolean;
  } | null;
  /**
   * Owner billing pressure for the sidebar nudge. Omitted on older responses.
   * `blocked` means spendable is zero without a payment method.
   */
  billingPressure?: "solvent" | "blocked" | "chargeable";
  /** What the clearinghouse holds for the owner's M4 apps, per plane. Omitted on older responses. */
  clearinghouseHeld?: SidebarGrantLine[];
  /** The builder's own account in the platform default app; null or omitted while it is on OpenMeter. */
  builderAccount?: BuilderAccountJson | null;
};

function hasDisplayableCredit(allowance: CreditPayload["creditAllowance"]): boolean {
  if (!allowance) return false;
  try {
    const remaining = BigInt(allowance.balanceUsdMicros || "0");
    const granted = BigInt(allowance.lifetimeGrantedUsdMicros || "0");
    return remaining > 0n || granted > 0n;
  } catch {
    return false;
  }
}

const LINK_CLASS = "block text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors";

/** One plane of what the clearinghouse holds for the owner's app users. */
function HeldLine({ line }: Readonly<{ line: SidebarGrantLine }>) {
  return (
    <Link href="/billing" className={LINK_CLASS} title="What the clearinghouse holds for your app users">
      Held for users{line.plane === "sandbox" ? " (sandbox)" : ""}{" "}
      <span className="font-mono tabular-nums text-zinc-400">{formatUsdMicrosSummary(line.heldUsdMicros)}</span>
    </Link>
  );
}

/** The builder's own account: its balance, or that it can't be read (never $0). */
function AccountLine({ account }: Readonly<{ account: BuilderAccountJson }>) {
  return (
    <Link href="/billing" className={LINK_CLASS} title="Your PymtHouse account balance">
      Account{" "}
      <span className="font-mono tabular-nums text-zinc-400">
        {account.state === "ok" ? formatUsdMicrosSummary(account.availableUsdMicros) : "unavailable"}
      </span>
    </Link>
  );
}

/**
 * Quiet credit balance lines for the dashboard sidebar user panel, from GET /api/v1/me/credits:
 * the builder's own account, when it is on the clearinghouse; the shared owner wallet (or, when Starter
 * spendable is exhausted without a card, a blocked nudge); then what the clearinghouse holds for the
 * owner's M4 app users on each plane.
 */
export default function SidebarCreditPreview() {
  const [balanceLabel, setBalanceLabel] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [held, setHeld] = useState<SidebarGrantLine[]>([]);
  const [account, setAccount] = useState<BuilderAccountJson | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    void (async () => {
      try {
        const res = await fetch("/api/v1/me/credits", {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) return;
        const body = (await res.json()) as CreditPayload;
        if (cancelled) return;
        setHeld(body.clearinghouseHeld ?? []);
        setAccount(body.builderAccount ?? null);
        if (body.billingPressure === "blocked") {
          setBlocked(true);
          setBalanceLabel(null);
          return;
        }
        if (!hasDisplayableCredit(body.creditAllowance)) return;
        setBlocked(false);
        setBalanceLabel(
          formatUsdMicrosSummary(body.creditAllowance!.balanceUsdMicros),
        );
      } catch {
        // Non-blocking preview — ignore abort/network/OpenMeter failures.
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  let wallet: ReactNode = null;
  if (blocked) {
    wallet = (
      <Link
        href="/billing"
        className="block text-[11px] text-amber-400/90 hover:text-amber-300 transition-colors"
        title="Add a payment method to continue on Owner Paid"
      >
        Payment method required
      </Link>
    );
  } else if (balanceLabel) {
    wallet = (
      <Link href="/billing" className={LINK_CLASS} title="View billing and prepaid credits">
        Credits{" "}
        <span className="font-mono tabular-nums text-zinc-400">{balanceLabel}</span>
      </Link>
    );
  }

  if (!account && !wallet && held.length === 0) return null;

  return (
    <>
      {account ? <AccountLine account={account} /> : null}
      {wallet}
      {held.map((line) => (
        <HeldLine key={line.plane} line={line} />
      ))}
    </>
  );
}
