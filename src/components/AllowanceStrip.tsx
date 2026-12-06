import type { ReactNode } from "react";

import CreditUsageBar from "@/components/CreditUsageBar";
import InfoTooltip from "@/components/InfoTooltip";
import { formatUsedPercent, usedPercent } from "@/lib/credit-usage";
import {
  formatUsdMicrosSummary,
  hasPositiveUsdMicrosBalance,
} from "@/lib/format-usd-micros";

type AllowanceStripProps = Readonly<{
  /** Live prepaid credit remaining (USD micros) — same ledger as the mint/balance gates. */
  balanceUsdMicros: string;
  /** Lifetime prepaid grants (USD micros). */
  lifetimeGrantedUsdMicros: string;
  /** Lifetime grants minus live balance (USD micros). */
  consumedUsdMicros: string;
  /** Signed / metered request count this period (usage context only). */
  requestCount: number;
  /** Optional actions (e.g. Fund with MoonPay), aligned to the top-right. */
  actions?: ReactNode;
}>;

const ACCOUNT_SCOPE_TIP =
  "Prepaid credits for your account — usable across all apps you own.";

/**
 * Prepaid credit strip backed by the live Konnect/OpenMeter credit ledger
 * (not period network fees vs a fixed $5 Starter estimate).
 */
export default function AllowanceStrip({
  balanceUsdMicros,
  lifetimeGrantedUsdMicros,
  consumedUsdMicros,
  requestCount,
  actions,
}: AllowanceStripProps) {
  const granted = parseNonNegativeMicros(lifetimeGrantedUsdMicros);
  const remaining = parseNonNegativeMicros(balanceUsdMicros);
  const consumed = parseNonNegativeMicros(consumedUsdMicros);
  if (granted == null || remaining == null || consumed == null) {
    return null;
  }

  // Nothing to show until at least one grant exists (or residual live balance).
  if (granted <= 0n && remaining <= 0n) {
    return null;
  }

  const hasAccess = hasPositiveUsdMicrosBalance(remaining.toString());
  const pct = usedPercent(consumed, granted > 0n ? granted : remaining + consumed);

  const grantedDisplay = granted > 0n ? granted : remaining;

  return (
    <div className="mb-5 flex flex-col gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-zinc-500">
            Prepaid credits
          </p>
          <InfoTooltip label={ACCOUNT_SCOPE_TIP} wide />
          {!hasAccess && (
            <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-amber-400">
              Exhausted
            </span>
          )}
        </div>
        {actions ? <div className="shrink-0">{actions}</div> : null}
      </div>

      <div className="flex flex-wrap items-baseline gap-3">
        <span className="font-mono text-[15px] tabular-nums leading-none text-zinc-400">
          <b className="mr-0.5 text-[22px] font-medium tracking-[-0.01em] text-zinc-100">
            {formatUsdMicrosSummary(remaining.toString())}
          </b>
          <span className="text-zinc-500">
            {" "}
            / {formatUsdMicrosSummary(grantedDisplay.toString())} remaining
          </span>
        </span>
      </div>

      <CreditUsageBar pct={pct} hasBalance={hasAccess} label="Prepaid credits used" />

      <div className="flex flex-wrap items-baseline justify-between gap-4 text-[12px] text-zinc-500">
        <span className="font-mono">
          <b className="font-medium text-zinc-300">{requestCount.toLocaleString()}</b> signed
          requests this period
          {" · "}
          <b className="font-medium text-zinc-300">
            {formatUsdMicrosSummary(consumed.toString())}
          </b>{" "}
          credits consumed
        </span>
        <span className="font-mono text-[11.5px] text-zinc-600">
          {formatUsedPercent(pct)}% used
        </span>
      </div>
    </div>
  );
}

function parseNonNegativeMicros(raw: string): bigint | null {
  try {
    const value = BigInt(raw || "0");
    return value < 0n ? 0n : value;
  } catch {
    return null;
  }
}
