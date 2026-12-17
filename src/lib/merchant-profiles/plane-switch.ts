/**
 * Move an app between its live and sandbox connected accounts.
 */
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { getAppMerchantAccount, isMerchantAccountReady } from "./account";
import { syncConnectedAccountFlags } from "./account-flags";
import { activateAppPlane } from "./app-link";

async function bestEffort(
  step: string,
  clientId: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.warn(
      `${step} after plane switch failed`,
      sanitizeForLog(clientId),
      sanitizeForLog(err),
    );
  }
}

export type MerchantConnectPlaneSwitch = {
  changed: boolean;
  livemode: boolean;
  /** Account restored for the target plane, or null when it needs onboarding. */
  accountId: string | null;
  /** True when the target plane can already charge end users. */
  ready: boolean;
};

/**
 * Move the app between the sandbox and live Stripe planes. Each plane keeps its
 * own merchant profile, so the app collects on the target plane's account at
 * once, or on none when that plane was never set up.
 *
 * Callers own the caveat that `billingMode: "merchant"` on a plane that has not
 * finished onboarding cannot sell paid plans until it does.
 */
export async function switchMerchantConnectPlane(input: {
  clientId: string;
  livemode: boolean;
}): Promise<MerchantConnectPlaneSwitch> {
  const { clientId, livemode } = input;
  const changed = await activateAppPlane(clientId, livemode);
  return refreshAfterPlaneSwitch(clientId, livemode, changed);
}

/** Run Stripe and OpenMeter calls only after the plane change has committed. */
export async function refreshAfterPlaneSwitch(
  clientId: string,
  livemode: boolean,
  changed: boolean,
): Promise<MerchantConnectPlaneSwitch> {
  const account = await getAppMerchantAccount(clientId, livemode);
  if (!changed || !account) {
    return {
      changed,
      livemode,
      accountId: account?.accountId ?? null,
      ready: isMerchantAccountReady(account),
    };
  }

  // Invoices must name this plane's merchant even when Stripe is unreachable.
  const { pushStoredSupplier } = await import("@/lib/openmeter/supplier-sync");
  await bestEffort("supplier push", clientId, () => pushStoredSupplier(clientId));
  // The stored flags can be old; ask Stripe what the account can do now.
  await bestEffort("Connect flag refresh", clientId, () =>
    syncConnectedAccountFlags(clientId, account.accountId, livemode),
  );
  return {
    changed: true,
    livemode,
    accountId: account.accountId,
    ready: isMerchantAccountReady(
      await getAppMerchantAccount(clientId, livemode),
    ),
  };
}
