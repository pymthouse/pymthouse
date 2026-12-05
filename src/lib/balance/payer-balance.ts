/**
 * A payer's balance, read from where its app's money is held (`developer_apps.balance_authority`).
 *
 * An `openmeter` app's balance is a Konnect figure: plan allowance and prepaid credit. Each route reads the
 * OpenMeter figure it documents, so the OpenMeter view is the caller's own type. An `m4` app's balance is
 * the payer's allocation at the clearinghouse (docs/adr-owner-tenants.md): what was granted to it, what it
 * spent and what is available. The two mean different things; a route maps each to its own body.
 */

/** A payer's allocation at the clearinghouse, as the payment provider reported it at `asOf`. */
export type ClearinghouseBalance = {
  source: "clearinghouse";
  asOf: Date;
  /** Null when the payer has no allocation yet: nothing was paid, so every amount is zero. */
  allocationId: string | null;
  /** The provider's word for the allocation (`active`, `revoked`, …); null with no allocation. */
  status: string | null;
  /** Floored to micros. Can be negative: the cap can overshoot, funds are not reserved. */
  availableUsdMicros: bigint;
  /** Null when the provider did not report it: unknown, never zero. */
  grantedUsdMicros: bigint | null;
  spentUsdMicros: bigint | null;
};

export type OpenMeterBalance<View> = { source: "openmeter"; view: View };

export type PayerBalance<View> = OpenMeterBalance<View> | ClearinghouseBalance;

/**
 * `not_configured`: the app reads OpenMeter and OpenMeter is not configured. `unavailable`: the
 * clearinghouse or its payment provider could not be read now; the balance is unknown, never zero.
 */
export type PayerBalanceRead<View> =
  | { kind: "ok"; balance: PayerBalance<View> }
  | { kind: "not_configured" }
  | { kind: "unavailable"; detail: string };

export type PayerRef = {
  /** The developer app id, its public `app_…` client id or its M2M client id. */
  appOrClientId: string;
  externalUserId: string;
};

/** The route's own OpenMeter read; null when OpenMeter is not configured. */
export type OpenMeterBalanceRead<View> = (payer: { clientId: string; externalUserId: string }) => Promise<View | null>;
