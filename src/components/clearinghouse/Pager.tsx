import Link from "next/link";

import { pageCount } from "@/lib/clearinghouse/management/paging";

type PagerProps = Readonly<{
  page: number;
  pageSize: number;
  total: number;
  /** What one row is, for the count: "payer", "payment". */
  noun: string;
  hrefFor: (page: number) => string;
}>;

const LINK = "rounded border border-white/[0.08] px-2.5 py-1 text-zinc-300 transition-colors hover:bg-white/[0.04]";
const OFF = "rounded border border-white/[0.04] px-2.5 py-1 text-zinc-600";

/** Previous and next links for a table paged in the URL. */
export default function Pager({ page, pageSize, total, noun, hrefFor }: PagerProps) {
  const pages = pageCount(total, pageSize);
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-[12px] text-zinc-500">
      <span>
        {total} {total === 1 ? noun : `${noun}s`} · page {Math.min(page, pages)} of {pages}
      </span>
      {pages > 1 ? (
        <span className="flex gap-2">
          {page > 1 ? (
            <Link className={LINK} href={hrefFor(Math.min(page - 1, pages))}>
              Previous
            </Link>
          ) : (
            <span className={OFF}>Previous</span>
          )}
          {page < pages ? (
            <Link className={LINK} href={hrefFor(page + 1)}>
              Next
            </Link>
          ) : (
            <span className={OFF}>Next</span>
          )}
        </span>
      ) : null}
    </div>
  );
}
