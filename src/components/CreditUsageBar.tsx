import { usageBarTone, type UsageBarTone } from "@/lib/credit-usage";

type CreditUsageBarProps = Readonly<{
  /** Percent used, 0–100. */
  pct: number;
  /** False once nothing is left. */
  hasBalance: boolean;
  /** Accessible name of the meter. */
  label: string;
}>;

const TONE_CLASS: Record<UsageBarTone, string> = {
  ok: "bg-gradient-to-r from-emerald-600 to-emerald-400",
  near_exhausted: "bg-gradient-to-r from-amber-600 to-amber-400",
  exhausted: "bg-amber-500",
};

/** The used-credit bar shared by the billing page's credit strips. */
export default function CreditUsageBar({ pct, hasBalance, label }: CreditUsageBarProps) {
  return (
    <div className="relative h-1.5 overflow-hidden rounded-[3px] bg-zinc-800">
      <meter className="absolute inset-0 h-full w-full opacity-0" min={0} max={100} value={pct} aria-label={label} />
      <div
        className={`pointer-events-none absolute inset-y-0 left-0 rounded-[3px] ${TONE_CLASS[usageBarTone(pct, hasBalance)]}`}
        style={{ width: `${pct}%` }}
        aria-hidden
      />
    </div>
  );
}
