import Link from "next/link";

import CreditUsageBar from "@/components/CreditUsageBar";
import InfoTooltip from "@/components/InfoTooltip";
import type { OwnerGrantRead } from "@/lib/balance/owner-grant-view";
import { formatUsedPercent, usedPercent } from "@/lib/credit-usage";
import { formatUsdMicrosSummary } from "@/lib/format-usd-micros";

type GrantAudience = "owner" | "operator";

type ClearinghouseGrantStripProps = Readonly<{
  read: OwnerGrantRead;
  /** Who is reading: the app's owner by default, or an operator looking at someone's app. */
  audience?: GrantAudience;
  /** Where the grant's payers and payments are shown; no link when absent. */
  detailsHref?: string;
}>;

const PLANE_LABEL = { live: "Live", sandbox: "Sandbox" } as const;

const TITLE: Record<GrantAudience, string> = {
  owner: "Held for your app users",
  operator: "Held at the clearinghouse",
};

const GRANT_TIP: Record<GrantAudience, string> = {
  owner:
    "What the clearinghouse holds for this app on this plane. Your users' payments " +
    "fund their own allocations; your own top-ups stay unallotted until they are allotted. Spent is what " +
    "jobs have used.",
  operator:
    "What the clearinghouse holds for this app on this plane. Its users' payments " +
    "fund their own allocations; the owner's top-ups stay unallotted until they are allotted. Spent is what " +
    "jobs have used.",
};

function Heading({ read, audience = "owner", detailsHref }: ClearinghouseGrantStripProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-zinc-500">
        {TITLE[audience]}
      </p>
      <span className="text-[12px] text-zinc-300">{read.app.name}</span>
      <span className="rounded border border-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-zinc-400">
        {PLANE_LABEL[read.plane]}
      </span>
      <InfoTooltip label={GRANT_TIP[audience]} wide />
      {detailsHref ? (
        <Link href={detailsHref} className="ml-auto text-[12px] text-zinc-400 transition-colors hover:text-zinc-200">
          Payers and payments
        </Link>
      ) : null}
    </div>
  );
}

/** What the clearinghouse holds for one of the owner's apps on one plane (`readOwnerGrants`). */
export default function ClearinghouseGrantStrip(props: ClearinghouseGrantStripProps) {
  const { read } = props;
  if (read.kind === "unavailable") {
    return (
      <div className="mb-5 flex flex-col gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-4 py-3.5">
        <Heading {...props} />
        <p className="text-[12px] text-zinc-500">The clearinghouse balance can&apos;t be read right now.</p>
      </div>
    );
  }

  const { grant } = read;
  const held = BigInt(grant.heldUsdMicros);
  const pct = usedPercent(BigInt(grant.spentUsdMicros), BigInt(grant.paidInUsdMicros));

  return (
    <div className="mb-5 flex flex-col gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-4 py-3.5">
      <Heading {...props} />
      <span className="font-mono text-[15px] tabular-nums leading-none text-zinc-400">
        <b className="mr-0.5 text-[22px] font-medium tracking-[-0.01em] text-zinc-100">
          {formatUsdMicrosSummary(grant.heldUsdMicros)}
        </b>
        <span className="text-zinc-500"> held of {formatUsdMicrosSummary(grant.paidInUsdMicros)} paid in</span>
      </span>
      <CreditUsageBar pct={pct} hasBalance={held > 0n} label="Clearinghouse balance spent" />
      <div className="flex flex-wrap items-baseline justify-between gap-4 text-[12px] text-zinc-500">
        <span className="font-mono">
          <b className="font-medium text-zinc-300">{formatUsdMicrosSummary(grant.allottedUsdMicros)}</b> in users&apos;
          allocations
          {" · "}
          <b className="font-medium text-zinc-300">{formatUsdMicrosSummary(grant.unallottedUsdMicros)}</b> unallotted
          {" · "}
          <b className="font-medium text-zinc-300">{formatUsdMicrosSummary(grant.spentUsdMicros)}</b> spent
        </span>
        <span className="font-mono text-[11.5px] text-zinc-600">{formatUsedPercent(pct)}% spent</span>
      </div>
    </div>
  );
}
