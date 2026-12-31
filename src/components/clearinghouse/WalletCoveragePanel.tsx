import {
  BADGE,
  BODY_ROW,
  EMPTY,
  HEAD_ROW,
  SECTION_TITLE,
  TABLE,
  TABLE_FRAME,
  TD,
  TD_ID,
  TD_MONEY,
  TH,
  TH_RIGHT,
} from "@/components/clearinghouse/table-styles";
import type { M4Money } from "@/lib/clearinghouse/m4-client";
import type { WalletCoverage } from "@/lib/clearinghouse/management/wallet-coverage";

type WalletCoveragePanelProps = Readonly<{ coverage: WalletCoverage }>;

const SIGNER_REASON: Record<string, string> = {
  not_configured: "the clearinghouse has no signer address",
  unavailable: "the signer could not be reached",
  no_identity: "the signer answered without its address and a signature",
};

/** An amount exactly as the clearinghouse states it. */
function money({ amount, currency }: M4Money): string {
  return `${amount} ${currency}`;
}

function confirmedThrough(block: number): string {
  return block < 0 ? "First snapshot" : `Block ${block}`;
}

/**
 * The clearinghouse wallet beside the grants it must cover (docs/design-management-ui.md §4.1). It states
 * what the engine reports and converts nothing: the deposit is ETH, grants are USD, and a person judges.
 */
export default function WalletCoveragePanel({ coverage }: WalletCoveragePanelProps) {
  return (
    <section>
      <h2 className={SECTION_TITLE}>Wallet coverage</h2>
      <p className="mb-3 text-[12px] text-zinc-500">
        The TicketBroker deposit and reserve as the payment provider has confirmed them, beside what every
        grant may still spend. Nothing is converted between ETH and USD and no margin is computed.
      </p>
      {coverage.kind === "ok" ? <Report report={coverage.report} /> : null}
      {coverage.kind === "not_reported" ? (
        <p className={EMPTY}>This clearinghouse&apos;s payment provider does not report the wallet.</p>
      ) : null}
      {coverage.kind === "unavailable" ? (
        <p className={EMPTY}>The wallet report can&apos;t be read right now.</p>
      ) : null}
    </section>
  );
}

function Report({ report }: Readonly<{ report: Extract<WalletCoverage, { kind: "ok" }>["report"] }>) {
  const { signer } = report;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-zinc-300">
        <span className={`${BADGE} mr-2 ${signer.ready ? "text-emerald-300/80" : "text-amber-300/80"}`}>
          {signer.ready ? "Signer answers" : "Signer not ready"}
        </span>
        {signer.ready ? null : (
          <span className="text-[12px] text-zinc-500">
            {(signer.reason && SIGNER_REASON[signer.reason]) ?? signer.reason ?? "no reason given"}
          </span>
        )}
      </p>

      {report.escrow.length === 0 ? (
        <p className={EMPTY}>
          The deposit is not followed: the payment provider&apos;s on-chain listener is off. This is not a
          deposit of zero.
        </p>
      ) : (
        <div className={TABLE_FRAME}>
          <table className={TABLE}>
            <thead>
              <tr className={HEAD_ROW}>
                <th className={TH}>Chain</th>
                <th className={TH}>Sender</th>
                <th className={TH_RIGHT}>Deposit</th>
                <th className={TH_RIGHT}>Reserve</th>
                <th className={TH}>Confirmed through</th>
              </tr>
            </thead>
            <tbody>
              {report.escrow.map((account) => (
                <tr key={`${account.chainId}:${account.contractAddress}:${account.sender}`} className={BODY_ROW}>
                  <td className={TD}>{account.chainId}</td>
                  <td className={TD_ID} title={`TicketBroker ${account.contractAddress}`}>
                    {account.sender}
                  </td>
                  <td className={TD_MONEY}>{money(account.deposit)}</td>
                  <td className={TD_MONEY}>{money(account.reserve)}</td>
                  <td className={TD}>{confirmedThrough(account.confirmedThroughBlock)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {report.unspentGrants.length === 0 ? (
        <p className={EMPTY}>The clearinghouse holds no grant.</p>
      ) : (
        <ul className="flex flex-col gap-1 text-sm text-zinc-300">
          {report.unspentGrants.map((total) => (
            <li key={total.unspent.currency}>
              <b className="font-mono font-medium tabular-nums text-zinc-100">{money(total.unspent)}</b>
              <span className="text-zinc-500">
                {" "}
                unspent across {total.grants} {total.grants === 1 ? "grant" : "grants"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
