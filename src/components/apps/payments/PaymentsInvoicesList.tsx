"use client";

import type { InvoiceRow } from "./types";

export default function PaymentsInvoicesList({ invoices }: Readonly<{ invoices: InvoiceRow[] }>) {
  if (invoices.length === 0) {
    return <p className="text-sm text-zinc-500">No customer invoices yet.</p>;
  }
  return (
    <ul className="divide-y divide-white/[0.06] text-sm">
      {invoices.map((inv) => (
        <li key={inv.id} className="py-2 flex justify-between gap-4">
          <div className="min-w-0">
            <span className="font-mono text-zinc-200">{inv.number ?? inv.id}</span>
            {inv.customerKey ? (
              <p className="mt-0.5 truncate font-mono text-xs text-zinc-500">
                {inv.customerKey}
              </p>
            ) : null}
          </div>
          <span className="shrink-0 text-zinc-400">
            {inv.totalAmount} {inv.currency} · {inv.status}
          </span>
        </li>
      ))}
    </ul>
  );
}
