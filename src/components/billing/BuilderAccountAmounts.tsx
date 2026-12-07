import type { BuilderAccountJson } from "@/lib/balance/builder-balance";
import { formatUsdMicrosSummary } from "@/lib/format-usd-micros";

/** The account's available balance, and what was added and spent when the provider reports them. */
export default function BuilderAccountAmounts({
  account,
}: Readonly<{ account: Extract<BuilderAccountJson, { state: "ok" }> }>) {
  return (
    <>
      <span className="font-mono text-[15px] tabular-nums leading-none text-zinc-400">
        <b className="mr-0.5 text-[22px] font-medium tracking-[-0.01em] text-zinc-100">
          {formatUsdMicrosSummary(account.availableUsdMicros)}
        </b>
        <span className="text-zinc-500"> available</span>
      </span>
      {account.grantedUsdMicros !== null && account.spentUsdMicros !== null ? (
        <span className="font-mono text-[12px] text-zinc-500">
          <b className="font-medium text-zinc-300">{formatUsdMicrosSummary(account.grantedUsdMicros)}</b> added
          {" · "}
          <b className="font-medium text-zinc-300">{formatUsdMicrosSummary(account.spentUsdMicros)}</b> spent
        </span>
      ) : null}
    </>
  );
}
