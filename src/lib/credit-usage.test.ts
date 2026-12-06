import assert from "node:assert/strict";
import test from "node:test";

import { formatUsedPercent, usageBarTone, usedPercent } from "@/lib/credit-usage";

test("used percent is kept between 0 and 100, and nothing granted is 0", () => {
  assert.equal(usedPercent(44_335n, 95_000_000n), 0.04);
  assert.equal(usedPercent(5n, 10n), 50);
  assert.equal(usedPercent(20n, 10n), 100);
  assert.equal(usedPercent(-1n, 10n), 0);
  assert.equal(usedPercent(5n, 0n), 0);
});

test("the bar is exhausted with nothing left and near exhausted from 90%", () => {
  assert.equal(usageBarTone(10, false), "exhausted");
  assert.equal(usageBarTone(90, true), "near_exhausted");
  assert.equal(usageBarTone(89.99, true), "ok");
});

test("a percentage shows one place below 10% and none above", () => {
  assert.equal(formatUsedPercent(0.04), "0.0");
  assert.equal(formatUsedPercent(9.95), "9.9");
  assert.equal(formatUsedPercent(42.4), "42");
});
