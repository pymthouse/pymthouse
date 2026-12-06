/**
 * A builder's own account (docs/adr-app-tenants.md): their allocation as a user of the platform
 * default app, read from the clearinghouse. It is separate from the OpenMeter owner wallet, which
 * stays while each owner's balance is moved, and from the owner billing data, which needs OpenMeter.
 *
 * Null while builders' accounts are not on the clearinghouse: the default app is on OpenMeter, or
 * there is none. An account that cannot be read is `unavailable`, never $0.
 */
import { readClearinghousePayerBalance, type ClearinghousePayerBalanceDeps } from "@/lib/balance/clearinghouse-payer-balance";
import { defaultPayerBalanceDeps } from "@/lib/balance/read-payer-balance";
import { loadAppBalanceBinding, type AppBalanceBinding } from "@/lib/clearinghouse/authority";
import { builderAccountApp, type BuilderAccountApp } from "@/lib/clearinghouse/builder-account";
import { topUpPlaneMatches } from "@/lib/stripe/builder-topup-checkout";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { platformStripeKey } from "@/lib/stripe/topup-checkout";

export type BuilderAccountBalance = {
  /** Whether the builder can add credit now (`POST /api/v1/me/credits/top-up`). */
  canTopUp: boolean;
} & (
  | {
      kind: "ok";
      asOf: Date;
      /** Can be negative: the cap can overshoot, funds are not reserved. */
      availableUsdMicros: bigint;
      /** Null when the provider did not report it: unknown, never zero. */
      grantedUsdMicros: bigint | null;
      spentUsdMicros: bigint | null;
    }
  | { kind: "unavailable" }
);

export type BuilderBalanceDeps = ClearinghousePayerBalanceDeps & {
  builderAccountApp: () => Promise<BuilderAccountApp | null>;
  loadBinding: (appId: string) => Promise<AppBalanceBinding | null>;
  platformStripeKey: () => { livemode: boolean } | null;
};

export const defaultBuilderBalanceDeps: BuilderBalanceDeps = {
  ...defaultPayerBalanceDeps,
  builderAccountApp,
  loadBinding: loadAppBalanceBinding,
  platformStripeKey,
};

export async function readBuilderAccountBalance(
  userId: string,
  deps: BuilderBalanceDeps = defaultBuilderBalanceDeps,
): Promise<BuilderAccountBalance | null> {
  const app = await deps.builderAccountApp();
  const binding = app ? await deps.loadBinding(app.developerAppId) : null;
  if (!app || binding?.authority !== "m4") return null;
  const [read, appLivemode] = await Promise.all([
    readClearinghousePayerBalance(binding, userId, deps),
    deps.livemode(app.developerAppId),
  ]);
  const canTopUp = topUpPlaneMatches(appLivemode, deps.platformStripeKey());
  if (read.kind !== "ok" || read.balance.source !== "clearinghouse") {
    return { kind: "unavailable", canTopUp };
  }
  const { asOf, availableUsdMicros, grantedUsdMicros, spentUsdMicros } = read.balance;
  return { kind: "ok", canTopUp, asOf, availableUsdMicros, grantedUsdMicros, spentUsdMicros };
}

/** The account as JSON (amounts as decimal strings), for `GET /api/v1/me/credits` and the billing page. */
export type BuilderAccountJson =
  | { state: "ok"; canTopUp: boolean; asOf: string; availableUsdMicros: string; grantedUsdMicros: string | null; spentUsdMicros: string | null }
  | { state: "unavailable"; canTopUp: boolean };

export function builderAccountJson(balance: BuilderAccountBalance): BuilderAccountJson {
  if (balance.kind === "unavailable") return { state: "unavailable", canTopUp: balance.canTopUp };
  return {
    state: "ok",
    canTopUp: balance.canTopUp,
    asOf: balance.asOf.toISOString(),
    availableUsdMicros: balance.availableUsdMicros.toString(),
    grantedUsdMicros: balance.grantedUsdMicros?.toString() ?? null,
    spentUsdMicros: balance.spentUsdMicros?.toString() ?? null,
  };
}

/** The account as JSON for a page or route: a failed read is `unavailable` (with no top-up), never thrown. */
export async function readBuilderAccountJson(
  userId: string,
  deps: BuilderBalanceDeps = defaultBuilderBalanceDeps,
): Promise<BuilderAccountJson | null> {
  try {
    const balance = await readBuilderAccountBalance(userId, deps);
    return balance ? builderAccountJson(balance) : null;
  } catch (err) {
    console.warn("builder-balance: account read failed", sanitizeForLog(err instanceof Error ? err.message : String(err)));
    return { state: "unavailable", canTopUp: false };
  }
}
