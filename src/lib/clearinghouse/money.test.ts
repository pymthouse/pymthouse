import assert from "node:assert/strict";
import test from "node:test";

import {
  decimalToUnits,
  decimalUsdToMicros,
  microsToUsdDecimal,
  moneyUsdMicros,
  unitsToMicrosHalfUp,
} from "@/lib/clearinghouse/money";

test("an amount within six places is exact under either rule", () => {
  for (const rounding of ["floor", "half_up"] as const) {
    assert.equal(decimalUsdToMicros("5", rounding), 5_000_000n);
    assert.equal(decimalUsdToMicros("0.000001", rounding), 1n);
    assert.equal(decimalUsdToMicros("12.5", rounding), 12_500_000n);
    assert.equal(decimalUsdToMicros("-0.25", rounding), -250_000n);
    assert.equal(decimalUsdToMicros("1.000000000", rounding), 1_000_000n);
  }
});

test("floor never shows more than there is, negative amounts included", () => {
  assert.equal(decimalUsdToMicros("4.999967083387864297", "floor"), 4_999_967n);
  assert.equal(decimalUsdToMicros("-0.0000001", "floor"), -1n);
  assert.equal(decimalUsdToMicros("-1.2345678", "floor"), -1_234_568n);
});

test("half up rounds half away from zero", () => {
  assert.equal(decimalUsdToMicros("0.000032916612135703", "half_up"), 33n);
  assert.equal(decimalUsdToMicros("0.0000005", "half_up"), 1n);
  assert.equal(decimalUsdToMicros("0.0000004999", "half_up"), 0n);
  assert.equal(decimalUsdToMicros("-0.0000005", "half_up"), -1n);
});

test("only a plain decimal string is an amount", () => {
  for (const raw of ["", "1e3", "01", "+1", ".5", "1.", "1,5", " 1", "NaN"]) {
    assert.equal(decimalUsdToMicros(raw, "floor"), null, raw);
  }
});

test("Money must be USD with a string amount", () => {
  assert.equal(moneyUsdMicros({ amount: "2", currency: "USD" }, "floor"), 2_000_000n);
  assert.equal(moneyUsdMicros({ amount: "2", currency: "EUR" }, "floor"), null);
  assert.equal(moneyUsdMicros({ amount: 2, currency: "USD" }, "floor"), null);
  assert.equal(moneyUsdMicros(null, "floor"), null);
});

test("micros print as signed dollars with six places", () => {
  assert.equal(microsToUsdDecimal(4_999_967n), "4.999967");
  assert.equal(microsToUsdDecimal(0n), "0.000000");
  assert.equal(microsToUsdDecimal(-250_000n), "-0.250000");
});

test("an amount converts exactly to any number of places", () => {
  assert.equal(decimalToUnits("0.000032916612135703", 18, "floor"), 32_916_612_135_703n);
  assert.equal(decimalToUnits("3", 18, "floor"), 3_000_000_000_000_000_000n);
  assert.equal(decimalToUnits("-0.5", 0, "half_up"), -1n);
  assert.equal(decimalToUnits("2", 0, "floor"), 2n);
});

test("units rescale to micros half away from zero", () => {
  assert.equal(unitsToMicrosHalfUp(32_916_612_135_703n, 18), 33n);
  assert.equal(unitsToMicrosHalfUp(499_999_999_999n, 18), 0n);
  assert.equal(unitsToMicrosHalfUp(500_000_000_000n, 18), 1n);
  assert.equal(unitsToMicrosHalfUp(-500_000_000_000n, 18), -1n);
  assert.equal(unitsToMicrosHalfUp(7n, 6), 7n);
  assert.equal(unitsToMicrosHalfUp(7n, 3), 7_000n);
});
