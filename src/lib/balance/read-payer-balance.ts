/**
 * The one place a payer's balance is routed by its app's balance authority: an `m4` app's money is
 * read from the clearinghouse, any other app's (and an unknown app's, as before) from OpenMeter through
 * the caller's own read.
 */
import { findAppEndUser } from "@/lib/billing/end-users";
import {
  readClearinghousePayerBalance,
  type ClearinghousePayerBalanceDeps,
} from "@/lib/balance/clearinghouse-payer-balance";
import type { OpenMeterBalanceRead, PayerBalanceRead, PayerRef } from "@/lib/balance/payer-balance";
import { loadAppBalanceBinding, loadAppLivemode, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { m4Client } from "@/lib/clearinghouse/m4-client";

export type PayerBalanceDeps = ClearinghousePayerBalanceDeps & {
  loadBinding: (appOrClientId: string) => Promise<AppBalanceBinding | null>;
};

export const defaultPayerBalanceDeps: PayerBalanceDeps = {
  loadBinding: loadAppBalanceBinding,
  livemode: loadAppLivemode,
  endUser: findAppEndUser,
  m4: m4Client,
  now: () => new Date(),
};

export async function readPayerBalance<View>(
  payer: PayerRef,
  openMeter: OpenMeterBalanceRead<View>,
  deps: PayerBalanceDeps = defaultPayerBalanceDeps,
): Promise<PayerBalanceRead<View>> {
  const binding = await deps.loadBinding(payer.appOrClientId);
  if (binding?.authority === "m4") {
    return readClearinghousePayerBalance(binding, payer.externalUserId, deps);
  }
  const view = await openMeter({ clientId: payer.appOrClientId, externalUserId: payer.externalUserId });
  return view === null ? { kind: "not_configured" } : { kind: "ok", balance: { source: "openmeter", view } };
}
