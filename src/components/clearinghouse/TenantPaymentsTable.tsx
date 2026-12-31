import { formatUtcDay } from "@/components/clearinghouse/format";
import {
  BADGE,
  BODY_ROW,
  EMPTY,
  HEAD_ROW,
  TABLE,
  TABLE_FRAME,
  TD,
  TD_ID,
  TD_MONEY,
  TH,
  TH_RIGHT,
} from "@/components/clearinghouse/table-styles";
import type { PaymentHistoryEntry } from "@/lib/clearinghouse/management/payment-history";
import type { PrepaidPurpose, ReceiptState } from "@/lib/clearinghouse/receipts";
import { formatUsdMicrosDisplay } from "@/lib/format-usd-micros";

type TenantPaymentsTableProps = Readonly<{
  payments: readonly PaymentHistoryEntry[];
  /** Whether the tenant shown is on the live plane, to mark a live payment that funded a sandbox grant. */
  livemode: boolean;
  /** Operators also see why a payment is not applied yet, and the Stripe account it was taken on. */
  operatorDetail: boolean;
}>;

const PURPOSE_LABEL: Record<PrepaidPurpose, string> = {
  end_user_prepaid: "User top-up",
  developer_grant_funding: "Grant funding",
  sandbox_grant_funding: "Sandbox grant funding",
};

const STATE_LABEL: Record<ReceiptState, string> = {
  received: "Received",
  grant_applied: "Applying",
  completed: "Applied",
  retry_due: "Retrying",
  needs_operator: "Needs an operator",
  held: "Held",
};

function stateClass(state: ReceiptState): string {
  if (state === "completed") return "text-emerald-300/80";
  if (state === "needs_operator" || state === "held") return "text-amber-300/80";
  return "text-zinc-400";
}

/** One page of the payments that funded a tenant, newest first: captured payments, not net of refunds. */
export default function TenantPaymentsTable({ payments, livemode, operatorDetail }: TenantPaymentsTableProps) {
  if (payments.length === 0) {
    return <p className={EMPTY}>No payment has funded this plane yet.</p>;
  }
  return (
    <div className={TABLE_FRAME}>
      <table className={TABLE}>
        <thead>
          <tr className={HEAD_ROW}>
            <th className={TH}>Date</th>
            <th className={TH}>Payer</th>
            <th className={TH}>For</th>
            <th className={TH_RIGHT}>Amount</th>
            <th className={TH}>State</th>
            <th className={TH}>Payment</th>
            {operatorDetail ? <th className={TH}>Stripe account</th> : null}
          </tr>
        </thead>
        <tbody>
          {payments.map((payment) => (
            <tr key={`${payment.livemode ? "live" : "test"}:${payment.paymentIntentId}`} className={BODY_ROW}>
              <td className={`${TD} whitespace-nowrap`}>{formatUtcDay(payment.createdAt)}</td>
              <td className={TD_ID}>{payment.payerId}</td>
              <td className={TD}>
                {PURPOSE_LABEL[payment.purpose] ?? payment.purpose}
                {payment.livemode === livemode ? null : (
                  <span className={`${BADGE} ml-2 text-zinc-400`} title="Paid on the live plane; it funds this sandbox grant">
                    Live payment
                  </span>
                )}
              </td>
              <td className={TD_MONEY}>{formatUsdMicrosDisplay(payment.amountUsdMicros)}</td>
              <td className={TD}>
                <span className={`${BADGE} ${stateClass(payment.state)}`}>{STATE_LABEL[payment.state] ?? payment.state}</span>
                {operatorDetail && payment.lastError ? (
                  <p className="mt-1 max-w-[28rem] break-words text-[12px] text-zinc-500">{payment.lastError}</p>
                ) : null}
              </td>
              <td className={TD_ID}>{payment.paymentIntentId}</td>
              {operatorDetail ? <td className={TD_ID}>{payment.stripeAccountId}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
