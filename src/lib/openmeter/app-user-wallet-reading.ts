/**
 * A read-only look at an app user's OpenMeter credit for one app, for moving it into their allocation in
 * the app's tenant (docs/adr-app-tenants.md, "Moving an app"). Like the owner wallet reader it creates
 * nothing and never mistakes an unreadable figure for zero.
 *
 * A user may have more than one customer for the app: their end-user customer and a legacy
 * `clientId:externalUserId` one. Each was theirs in that app alone, so their credit is the sum.
 */
import {
  konnectWalletCreditSource,
  readWalletCredit,
  type WalletCredit,
  type WalletCreditSource,
} from "@/lib/openmeter/wallet-credit-reading";

export type AppUserWalletReading =
  /** OpenMeter has no customer for the user under any of the keys. */
  | { kind: "none" }
  | (WalletCredit & {
      kind: "read";
      /**
       * Names of grants from sources PymtHouse does not know. They count as free, which the app user move
       * drops, so a reading with any is not moved automatically.
       */
      unknownGrantNames: string[];
    })
  | { kind: "unreadable"; detail: string };

/** Reads the credit of the user's customers under `customerKeys`. */
export type AppUserWalletReader = (customerKeys: string[]) => Promise<AppUserWalletReading>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function appUserWalletReader(source: WalletCreditSource): AppUserWalletReader {
  return async (customerKeys) => {
    if (!source.configured()) return { kind: "unreadable", detail: "Hosted OpenMeter on Konnect is not configured" };
    try {
      const total: WalletCredit = { balanceUsdMicros: 0n, paidUsdMicros: 0n, freeUsdMicros: 0n, pendingUsdMicros: 0n };
      const unknown = new Set<string>();
      let found = false;
      for (const key of new Set(customerKeys)) {
        const customerId = await source.findCustomerId(key);
        if (!customerId) continue;
        const read = await readWalletCredit(source, customerId);
        if (!read) return { kind: "unreadable", detail: `The credit balance of ${key} could not be read` };
        const { credit } = read;
        for (const name of read.unknownGrantNames) unknown.add(name);
        found = true;
        total.balanceUsdMicros += credit.balanceUsdMicros;
        total.paidUsdMicros += credit.paidUsdMicros;
        total.freeUsdMicros += credit.freeUsdMicros;
        total.pendingUsdMicros += credit.pendingUsdMicros;
      }
      return found ? { kind: "read", ...total, unknownGrantNames: [...unknown] } : { kind: "none" };
    } catch (err) {
      return { kind: "unreadable", detail: errorText(err) };
    }
  };
}

export const readAppUserWallet: AppUserWalletReader = appUserWalletReader(konnectWalletCreditSource);
