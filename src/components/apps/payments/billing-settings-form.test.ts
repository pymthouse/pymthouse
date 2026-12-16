import assert from "node:assert/strict";
import test from "node:test";

import {
  parseThresholdMicros,
  thresholdMicrosForPreview,
} from "./billing-settings-form";

test("a blank overage limit means the default, and zero stays zero", () => {
  assert.equal(parseThresholdMicros("  "), null);
  assert.equal(parseThresholdMicros("0"), "0");
  assert.equal(parseThresholdMicros("5.00"), "5000000");
});

test("an invalid overage limit stops a save but only blanks the preview", () => {
  assert.throws(() => parseThresholdMicros("abc"), /valid dollar amount/);
  assert.equal(thresholdMicrosForPreview("abc"), null);
});
