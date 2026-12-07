import Link from "next/link";

import BuilderAccountAmounts from "@/components/billing/BuilderAccountAmounts";
import type { BuilderAccountJson } from "@/lib/balance/builder-balance";

/**
 * The usage page's header for a builder whose account is on the clearinghouse: the balance that pays for
 * their own usage, as the billing page shows it, never $0 when it can't be read.
 */
export default function BuilderAccountSummary({ account }: Readonly<{ account: BuilderAccountJson }>) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-white/[0.05] bg-black/20 px-3 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-zinc-500">Your account</p>
        {account.state === "ok" ? (
          <BuilderAccountAmounts account={account} />
        ) : (
          <p className="text-xs text-zinc-500">Your account balance can&apos;t be read right now.</p>
        )}
      </div>
      <Link
        href="/billing"
        className="shrink-0 text-sm font-medium text-emerald-400 transition-colors hover:text-emerald-300"
      >
        View Billing →
      </Link>
    </div>
  );
}
