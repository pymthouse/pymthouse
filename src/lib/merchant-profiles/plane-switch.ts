/**
 * Move an app between its live and sandbox connected accounts.
 */
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { getAppMerchantAccount, isMerchantAccountReady } from "./account";
import { syncConnectedAccountFlags } from "./account-flags";
import { activateAppPlane } from "./app-link";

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
  const account = await getAppMerchantAccount(clientId, livemode);
  if (!changed || !account) {
    return {
      changed,
      livemode,
      accountId: account?.accountId ?? null,
      ready: isMerchantAccountReady(account),
    };
  }

  // The stored flags can be old; ask Stripe what the account can do now.
  try {
    await syncConnectedAccountFlags(clientId, account.accountId, livemode);
  } catch (err) {
    console.warn(
      "Connect flag refresh after plane switch failed",
      sanitizeForLog(clientId),
      sanitizeForLog(err),
    );
  }
  return {
    changed: true,
    livemode,
    accountId: account.accountId,
    ready: isMerchantAccountReady(
      await getAppMerchantAccount(clientId, livemode),
    ),
  };
}
