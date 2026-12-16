import assert from "node:assert/strict";
import test from "node:test";

import {
  overageChanges,
  overageFormFromStatus,
  parseOverageLimit,
  whoPaysChanges,
} from "./billing-settings-form";
import { statusFixture } from "./status-fixture";

test("a blank overage limit means the default, and zero stays zero", () => {
  assert.equal(parseOverageLimit("  "), null);
  assert.equal(parseOverageLimit("0"), "0");
  assert.equal(parseOverageLimit("5.00"), "5000000");
  assert.equal(parseOverageLimit("abc"), undefined);
});

test("an untouched overage form has nothing to save", () => {
  for (const softNegativeUsdMicros of [null, "0", "5000000"]) {
    const status = statusFixture({ softNegativeUsdMicros, progressiveBilling: false });
    assert.equal(overageChanges(status, overageFormFromStatus(status)), null);
  }
  const status = statusFixture({ softNegativeUsdMicros: "5000000" });
  assert.equal(
    overageChanges(status, { progressiveBilling: true, limitDisplay: "5" }),
    null,
  );
});

test("the overage card saves only the field that changed", () => {
  const status = statusFixture({ softNegativeUsdMicros: "5000000" });
  assert.deepEqual(
    overageChanges(status, { progressiveBilling: true, limitDisplay: "" }),
    { softNegativeUsdMicros: null },
  );
  assert.deepEqual(
    overageChanges(status, { progressiveBilling: false, limitDisplay: "5.00" }),
    { progressiveBilling: false },
  );
});

test("the who-pays card saves only a changed choice", () => {
  const status = statusFixture();
  assert.equal(whoPaysChanges(status, { billingMode: "owner_rollup", taxId: "" }), null);
  assert.deepEqual(whoPaysChanges(status, { billingMode: "merchant", taxId: "X1" }), {
    billingMode: "merchant",
  });
});

test("a missing tax id is sent along with the switch to users paying", () => {
  const status = statusFixture({ supplierGaps: ["tax_id"] });
  assert.deepEqual(
    whoPaysChanges(status, { billingMode: "merchant", taxId: " DE123 " }),
    { billingMode: "merchant", supplierTaxId: "DE123" },
  );
  assert.equal(
    whoPaysChanges(status, { billingMode: "owner_rollup", taxId: "DE123" }),
    null,
  );
});
