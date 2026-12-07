import assert from "node:assert/strict";
import test from "node:test";

import { testPaymentsFundGrants } from "@/lib/clearinghouse/test-funding";

test("test payments fund grants only where the setting is on, and never in production", () => {
  assert.equal(testPaymentsFundGrants({}), false);
  assert.equal(testPaymentsFundGrants({ CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS: "1" }), true);
  assert.equal(testPaymentsFundGrants({ CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS: "true" }), false);
  assert.equal(
    testPaymentsFundGrants({ CLEARINGHOUSE_TEST_PAYMENTS_FUND_GRANTS: "1", VERCEL_ENV: "production" }),
    false,
  );
});
