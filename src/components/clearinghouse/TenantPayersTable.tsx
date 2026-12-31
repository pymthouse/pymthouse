import { formatKnownUsdMicros, formatUtcDay } from "@/components/clearinghouse/format";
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
import type { PayerBalance, TenantPayer } from "@/lib/clearinghouse/management/payers";

type TenantPayersTableProps = Readonly<{ payers: readonly TenantPayer[] }>;

function statusOf(balance: PayerBalance): string {
  switch (balance.kind) {
    case "none":
      return "No allocation";
    case "unavailable":
      return "Unavailable";
    default:
      return balance.status;
  }
}

function amounts(balance: PayerBalance): [string, string, string] {
  if (balance.kind !== "ok") return ["—", "—", "—"];
  return [
    formatKnownUsdMicros(balance.grantedUsdMicros),
    formatKnownUsdMicros(balance.spentUsdMicros),
    formatKnownUsdMicros(balance.availableUsdMicros),
  ];
}

/** One page of a plane's payers with what each allocation holds; an amount that was not read is a dash. */
export default function TenantPayersTable({ payers }: TenantPayersTableProps) {
  if (payers.length === 0) {
    return <p className={EMPTY}>No payer has an allocation on this plane yet.</p>;
  }
  return (
    <div className={TABLE_FRAME}>
      <table className={TABLE}>
        <thead>
          <tr className={HEAD_ROW}>
            <th className={TH}>Payer</th>
            <th className={TH}>Status</th>
            <th className={TH_RIGHT}>Funded</th>
            <th className={TH_RIGHT}>Spent</th>
            <th className={TH_RIGHT}>Available</th>
            <th className={TH}>Since</th>
          </tr>
        </thead>
        <tbody>
          {payers.map((payer) => {
            const [funded, spent, available] = amounts(payer.balance);
            return (
              <tr key={payer.payerId} className={BODY_ROW}>
                <td className={TD_ID}>
                  {payer.payerId}
                  {payer.inFormerTenant ? (
                    <span
                      className={`${BADGE} ml-2 text-amber-300/80`}
                      title="Allotted in a tenant this plane was bound to before; its money is still there"
                    >
                      Former tenant
                    </span>
                  ) : null}
                </td>
                <td className={TD}>{statusOf(payer.balance)}</td>
                <td className={TD_MONEY}>{funded}</td>
                <td className={TD_MONEY}>{spent}</td>
                <td className={TD_MONEY}>{available}</td>
                <td className={`${TD} whitespace-nowrap`}>{formatUtcDay(payer.createdAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
