import AddCreditForm from "@/components/billing/AddCreditForm";
import InfoTooltip from "@/components/InfoTooltip";
import BuilderAccountAmounts from "@/components/billing/BuilderAccountAmounts";
import type { BuilderAccountJson } from "@/lib/balance/builder-balance";

const ACCOUNT_TIP =
  "Your PymtHouse account pays for your own usage, from any of your apps. Credit you add here is yours to " +
  "spend; your apps' users pay for themselves.";

/**
 * The builder's own account (`readBuilderAccountJson`): its balance, or that it can't be read (never $0),
 * and adding credit when the platform can take a payment for it. After Checkout the credit arrives by
 * webhook, so the balance may lag the return by a moment.
 */
export default function BuilderAccountSection({
  account,
  returnedFromCheckout,
}: Readonly<{ account: BuilderAccountJson; returnedFromCheckout: boolean }>) {
  return (
    <section className="mb-8">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-200">Your account</h2>
          <InfoTooltip label={ACCOUNT_TIP} wide />
        </div>
        {account.canTopUp ? <AddCreditForm /> : null}
      </div>
      <div className="flex flex-col gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-4 py-3.5">
        {account.state === "ok" ? (
          <BuilderAccountAmounts account={account} />
        ) : (
          <p className="text-[12px] text-zinc-500">Your account balance can&apos;t be read right now.</p>
        )}
        {returnedFromCheckout ? (
          <p className="text-[12px] text-emerald-400/90">
            Payment received. Your credit is being added and will show here shortly.
          </p>
        ) : null}
        {account.canTopUp ? null : (
          <p className="text-[12px] text-zinc-600">Adding credit isn&apos;t available right now.</p>
        )}
      </div>
    </section>
  );
}
