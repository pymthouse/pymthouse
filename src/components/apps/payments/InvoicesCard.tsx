"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { formatBillingUtcDate } from "@/lib/billing-format";
import CardError from "./CardError";
import { fetchInvoicePage, INVOICE_PAGE_SIZE } from "./requests";
import { CARD_CLASS, CARD_TITLE_CLASS, SECONDARY_BUTTON_CLASS } from "./styles";
import type { InvoiceRow } from "./types";
import { useCardAction } from "./useCardAction";

function InvoiceItem({ invoice }: Readonly<{ invoice: InvoiceRow }>) {
  const about = [
    invoice.issuedAt
      ? formatBillingUtcDate(invoice.issuedAt, { year: "numeric" })
      : null,
    invoice.customerKey,
  ].filter(Boolean);
  return (
    <li className="flex justify-between gap-4 py-2">
      <div className="min-w-0">
        <span className="text-zinc-200">{invoice.number ?? invoice.id}</span>
        {about.length > 0 ? (
          <p className="mt-0.5 truncate text-xs text-zinc-500">{about.join(" · ")}</p>
        ) : null}
      </div>
      <div className="shrink-0 text-right">
        <span className="tabular-nums text-zinc-200">
          {invoice.totalAmount} {invoice.currency}
        </span>
        <p className="mt-0.5 text-xs text-zinc-500">{invoice.status}</p>
      </div>
    </li>
  );
}

/** A new invoice can push one we already show onto the next page, so skip repeats. */
function appendPage(shown: InvoiceRow[] | null, items: InvoiceRow[]): InvoiceRow[] {
  const known = new Set(shown?.map(({ id }) => id));
  return [...(shown ?? []), ...items.filter(({ id }) => !known.has(id))];
}

/** Invoices sent to this app's users, newest page first. */
export default function InvoicesCard({ appId }: Readonly<{ appId: string }>) {
  const [invoices, setInvoices] = useState<InvoiceRow[] | null>(null);
  const [pagesLoaded, setPagesLoaded] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const { busy, error, run } = useCardAction();

  const loadPage = useCallback(
    (page: number) =>
      run(async () => {
        const result = await fetchInvoicePage(appId, page);
        setInvoices((shown) => appendPage(page === 1 ? null : shown, result.items));
        setPagesLoaded(page);
        setTotalCount(result.totalCount);
      }),
    [appId, run],
  );

  useEffect(() => {
    void loadPage(1);
  }, [loadPage]);

  const hasMore = pagesLoaded * INVOICE_PAGE_SIZE < totalCount;

  return (
    <section className={CARD_CLASS}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className={CARD_TITLE_CLASS}>Customer invoices</h3>
        <Link href="/billing" className="text-xs text-zinc-500 hover:text-emerald-400">
          Your own PymtHouse invoices
        </Link>
      </div>
      {invoices === null && busy ? (
        <p className="text-sm text-zinc-500">Loading invoices…</p>
      ) : null}
      {invoices?.length === 0 ? (
        <p className="text-sm text-zinc-500">No customer invoices yet.</p>
      ) : null}
      {invoices && invoices.length > 0 ? (
        <ul className="divide-y divide-white/[0.06] text-sm">
          {invoices.map((invoice) => (
            <InvoiceItem key={invoice.id} invoice={invoice} />
          ))}
        </ul>
      ) : null}
      <CardError message={error} />
      {hasMore || error ? (
        <button
          type="button"
          className={SECONDARY_BUTTON_CLASS}
          disabled={busy}
          onClick={() => void loadPage(pagesLoaded + 1)}
        >
          {error ? "Try again" : "Show more"}
        </button>
      ) : null}
    </section>
  );
}
