import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { appBillingConfig } from "@/db/schema";
import { DEFAULT_SOFT_NEGATIVE_USD_MICROS } from "@/lib/billing/overage-limits";
import {
  resolveSoftNegativeGate,
  softNegativeDenyReason,
} from "@/lib/billing/soft-negative-gate";
import {
  getUnbilledDebtDetails,
  getUnbilledDebtUsdMicros,
} from "@/lib/billing/unbilled-debt";
import { test as dbTest } from "@/test-utils/db-guard";
import {
  cleanupTestApp,
  seedDeveloperAppWithClient,
} from "@/test-utils/fixtures";

test("resolveSoftNegativeGate allows when spendable is positive", async () => {
  const result = await resolveSoftNegativeGate({
    clientId: "app_soft_neg",
    externalUserId: "eu_1",
    spendableUsdMicros: 1n,
    allowsOverageInvoicing: false,
  });
  assert.deepEqual(result, {
    allow: true,
    unbilledDebtUsdMicros: 0n,
    softNegativeUsdMicros: 0n,
  });
});

test("resolveSoftNegativeGate denies when overage is not allowed", async () => {
  const result = await resolveSoftNegativeGate({
    clientId: "app_soft_neg",
    externalUserId: "eu_1",
    spendableUsdMicros: 0n,
    allowsOverageInvoicing: false,
  });
  assert.deepEqual(result, {
    allow: false,
    unbilledDebtUsdMicros: 0n,
    softNegativeUsdMicros: 0n,
  });
});

test("resolveSoftNegativeGate denies an unfunded agent even when overage is allowed", async () => {
  // The agent zero is enforced at the gate, not assumed: overage eligibility
  // reads false for agents today, but a true here must still deny at $0.
  const result = await resolveSoftNegativeGate({
    clientId: "app_soft_neg",
    externalUserId: "agent:0123456789abcdef0123456789abcdef",
    spendableUsdMicros: 0n,
    allowsOverageInvoicing: true,
  });
  assert.deepEqual(result, {
    allow: false,
    unbilledDebtUsdMicros: 0n,
    softNegativeUsdMicros: 0n,
  });
});

test("resolveSoftNegativeGate lets a funded agent spend its prepaid credit", async () => {
  const result = await resolveSoftNegativeGate({
    clientId: "app_soft_neg",
    externalUserId: "agent:0123456789abcdef0123456789abcdef",
    spendableUsdMicros: 1n,
    allowsOverageInvoicing: true,
  });
  assert.deepEqual(result, {
    allow: true,
    unbilledDebtUsdMicros: 0n,
    softNegativeUsdMicros: 0n,
  });
});

test("resolveSoftNegativeGate applies the $2 default ceiling when soft-negative is unset", async () => {
  const result = await resolveSoftNegativeGate({
    clientId: "app_missing_soft_neg",
    externalUserId: "eu_1",
    spendableUsdMicros: 0n,
    allowsOverageInvoicing: true,
  });
  // Unset no longer means "no ceiling": the default bounds debt at $2, and the
  // debt lookup fails open to 0 here, so overage is still allowed.
  assert.equal(result.allow, true);
  assert.equal(result.softNegativeUsdMicros, DEFAULT_SOFT_NEGATIVE_USD_MICROS);
  assert.equal(result.unbilledDebtUsdMicros, 0n);
});

dbTest("resolveSoftNegativeGate lets a signed-in account overage past $0 with no ceiling", async (t) => {
  // Fail-open is unchanged for signed-in accounts: an explicit zero ceiling
  // (opted out) lets overage alone unlock past prepaid $0.
  const app = await seedDeveloperAppWithClient();
  t.after(async () => {
    await db.delete(appBillingConfig).where(eq(appBillingConfig.clientId, app.clientId));
    await cleanupTestApp(app);
  });
  await db.insert(appBillingConfig).values({
    id: randomUUID(),
    clientId: app.clientId,
    softNegativeUsdMicros: "0",
  });

  const result = await resolveSoftNegativeGate({
    clientId: app.clientId,
    externalUserId: "user_1",
    spendableUsdMicros: 0n,
    allowsOverageInvoicing: true,
  });
  assert.equal(result.allow, true, "the agent zero must not leak to signed-in accounts");
  assert.equal(result.softNegativeUsdMicros, 0n);
  assert.equal(result.unbilledDebtUsdMicros, 0n);
});

test("getUnbilledDebtUsdMicros returns 0 when OpenMeter is unavailable", async (t) => {
  const prevUrl = process.env.OPENMETER_URL;
  const prevKey = process.env.OPENMETER_API_KEY;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.OPENMETER_URL;
    else process.env.OPENMETER_URL = prevUrl;
    if (prevKey === undefined) delete process.env.OPENMETER_API_KEY;
    else process.env.OPENMETER_API_KEY = prevKey;
  });
  delete process.env.OPENMETER_URL;
  delete process.env.OPENMETER_API_KEY;

  assert.equal(
    await getUnbilledDebtUsdMicros({
      clientId: "app_debt",
      externalUserId: "eu_1",
    }),
    0n,
  );
  assert.equal(
    await getUnbilledDebtUsdMicros({
      clientId: "  ",
      externalUserId: "eu_1",
    }),
    0n,
  );
  assert.deepEqual(
    await getUnbilledDebtDetails({
      clientId: "app_debt",
      externalUserId: "eu_1",
    }),
    { usdMicros: 0n, source: "unavailable", ownerCostRail: false },
  );
});

test("softNegativeDenyReason separates ceiling, missing card, and non-overage plan", () => {
  assert.equal(
    softNegativeDenyReason({
      allowsOverageInvoicing: false,
      hasDefaultPaymentMethod: false,
      unbilledDebtUsdMicros: 0n,
      softNegativeUsdMicros: 2_000_000n,
    }),
    "no_payment_method",
  );
  assert.equal(
    softNegativeDenyReason({
      allowsOverageInvoicing: false,
      hasDefaultPaymentMethod: true,
      unbilledDebtUsdMicros: 0n,
      softNegativeUsdMicros: 2_000_000n,
    }),
    "overage_not_available",
  );
  assert.equal(
    softNegativeDenyReason({
      allowsOverageInvoicing: false,
      unbilledDebtUsdMicros: 0n,
      softNegativeUsdMicros: 2_000_000n,
    }),
    "overage_not_available",
  );
  assert.equal(
    softNegativeDenyReason({
      allowsOverageInvoicing: true,
      unbilledDebtUsdMicros: 2_000_000n,
      softNegativeUsdMicros: 2_000_000n,
    }),
    "debt_ceiling_reached",
  );
});

test("softNegativeDenyReason tells an unfunded network agent how to get funded", () => {
  const closed = { allowsOverageInvoicing: false, unbilledDebtUsdMicros: 0n, softNegativeUsdMicros: 0n };
  for (const hasDefaultPaymentMethod of [false, true, null]) {
    assert.equal(
      softNegativeDenyReason({
        ...closed,
        hasDefaultPaymentMethod,
        externalUserId: "agent:0123456789abcdef0123456789abcdef",
      }),
      "agent_not_funded",
    );
  }
  assert.equal(
    softNegativeDenyReason({ ...closed, hasDefaultPaymentMethod: false, externalUserId: "user_1" }),
    "no_payment_method",
  );
});
