/**
 * The clearinghouse's Money (`{ amount, currency }`, livepeer_builder contracts): `amount` is a decimal
 * string with as many places as the provider keeps (18 for a network fee converted to USD). PymtHouse
 * counts USD in micros, so an amount is converted exactly, digit by digit, and rounded once by the
 * rule the caller names: never through a binary float.
 */

/** `floor` never shows more than there is (a balance); `half_up` rounds half away from zero. */
export type MicrosRounding = "floor" | "half_up";

const DECIMAL = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;
const MICROS_PLACES = 6;

/**
 * A decimal amount in units of 10^-places (micros at 6, atto at 18), or null when it is not a plain
 * decimal. Exact: digits past `places` are rounded once by `rounding`.
 */
export function decimalToUnits(amount: string, places: number, rounding: MicrosRounding): bigint | null {
  const match = DECIMAL.exec(amount);
  if (!match) return null;
  const [, sign, whole, fraction = ""] = match;
  const kept = fraction.slice(0, places).padEnd(places, "0");
  const dropped = fraction.slice(places);
  const magnitude = BigInt(whole) * 10n ** BigInt(places) + BigInt(kept || "0");
  const negative = sign === "-";
  const exact = !/[1-9]/.test(dropped);
  let units = negative ? -magnitude : magnitude;
  if (!exact) {
    if (rounding === "floor" && negative) units -= 1n;
    if (rounding === "half_up" && dropped[0] >= "5") units += negative ? -1n : 1n;
  }
  return units;
}

/** A decimal USD amount in micros, or null when it is not a plain decimal. */
export function decimalUsdToMicros(amount: string, rounding: MicrosRounding): bigint | null {
  return decimalToUnits(amount, MICROS_PLACES, rounding);
}

/** Units of 10^-places rescaled to micros, rounded half away from zero. */
export function unitsToMicrosHalfUp(units: bigint, places: number): bigint {
  if (places <= MICROS_PLACES) return units * 10n ** BigInt(MICROS_PLACES - places);
  const divisor = 10n ** BigInt(places - MICROS_PLACES);
  const magnitude = units < 0n ? -units : units;
  const rounded = (magnitude + divisor / 2n) / divisor;
  return units < 0n ? -rounded : rounded;
}

/** A Money object's USD amount in micros; null when it is missing, not USD or not a decimal. */
export function moneyUsdMicros(value: unknown, rounding: MicrosRounding): bigint | null {
  if (!value || typeof value !== "object") return null;
  const { amount, currency } = value as { amount?: unknown; currency?: unknown };
  if (currency !== "USD" || typeof amount !== "string") return null;
  return decimalUsdToMicros(amount, rounding);
}

/** Micros as dollars with six places, signed: `-0.250000`. */
export function microsToUsdDecimal(micros: bigint): string {
  const magnitude = micros < 0n ? -micros : micros;
  const text = `${magnitude / 1_000_000n}.${(magnitude % 1_000_000n).toString().padStart(MICROS_PLACES, "0")}`;
  return micros < 0n ? `-${text}` : text;
}
