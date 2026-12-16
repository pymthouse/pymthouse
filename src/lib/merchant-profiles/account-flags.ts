/**
 * What Stripe says a connected account can do: read it, or receive it by webhook, and store it.
 */
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { refreshConnectedAccountStatus } from "@/lib/stripe/connect-accounts";
import { getAppMerchantAccount } from "./account";
import { ensureAppProfiles } from "./app-link";
import { appsStoringAccount } from "./legacy-columns";
import {
  saveAccountFlags,
  saveForApp,
  type AccountFlags,
  type StripeAccountRef,
} from "./profile-updates";
import { getProfileByAccount } from "./profiles";

/** Read the account's flags and seller details from Stripe and store them. */
export async function syncConnectedAccountFlags(
  clientId: string,
  accountId: string,
  livemode = true,
): Promise<AccountFlags> {
  const status = await refreshConnectedAccountStatus(accountId, livemode);
  const flags = {
    chargesEnabled: status.chargesEnabled,
    payoutsEnabled: status.payoutsEnabled,
    detailsSubmitted: status.detailsSubmitted,
  };
  const account = { accountId, livemode };
  await saveForApp(clientId, () => saveAccountFlags(account, flags));
  // Keep the invoice supplier in sync whenever flags are refreshed (return URL,
  // Account Link refresh, GET status). Without this, merchant mode sees an
  // empty country and name.
  await syncSupplierBestEffort(account);
  return flags;
}

async function syncSupplierBestEffort(account: StripeAccountRef): Promise<void> {
  try {
    const { syncSupplierFromStripe } = await import(
      "@/lib/openmeter/supplier-sync"
    );
    await syncSupplierFromStripe(account);
  } catch (err) {
    console.warn(
      "supplier sync after Connect flag refresh failed",
      sanitizeForLog(account.accountId),
      sanitizeForLog(err),
    );
  }
}

/**
 * Apply the flags from a verified `account.updated` webhook to the account's
 * profile, and so to every app that uses it. Ignored when no app or profile
 * has the account, or when the account is on the other plane
 * (`ignored: livemode_mismatch`).
 */
export async function applyConnectedAccountWebhookUpdate(
  input: AccountFlags & {
    accountId: string;
    /** Webhook plane: live ingress must not change sandbox accounts, and vice versa. */
    expectedLivemode: boolean;
  },
): Promise<{ updated: boolean; clientIds: string[]; ignored?: string }> {
  const { accountId, expectedLivemode: livemode } = input;
  let profile = await getProfileByAccount(accountId);
  if (!profile) {
    for (const appId of await appsStoringAccount(accountId)) {
      await ensureAppProfiles(appId);
    }
    profile = await getProfileByAccount(accountId);
  }
  if (!profile) {
    return { updated: false, clientIds: [] };
  }
  if (profile.livemode !== livemode) {
    return { updated: false, clientIds: [], ignored: "livemode_mismatch" };
  }
  const account = { accountId, livemode };
  const saved = await saveAccountFlags(account, {
    chargesEnabled: input.chargesEnabled,
    payoutsEnabled: input.payoutsEnabled,
    detailsSubmitted: input.detailsSubmitted,
  });
  await syncSupplierBestEffort(account);
  return { updated: true, clientIds: saved?.appIds ?? [] };
}

export async function syncMerchantConnectStatus(clientId: string): Promise<void> {
  const account = await getAppMerchantAccount(clientId);
  if (!account) {
    return;
  }
  await syncConnectedAccountFlags(clientId, account.accountId, account.livemode);
}
