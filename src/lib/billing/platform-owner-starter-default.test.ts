import assert from "node:assert/strict";
import nodeTest from "node:test";
import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { platformBillingSettings, users } from "@/db/schema";
import {
  DEFAULT_BUILDER_STARTER_CREDIT_USD_MICROS,
  PLATFORM_BILLING_SETTINGS_ID,
  coerceOwnerStarterPlanName,
  normalizeOwnerStarterPlanName,
  resolveBuilderStarterCredit,
  resolvePlatformOwnerStarterDefault,
  setBuilderStarterCredit,
  setPlatformOwnerStarterIncludedUsdMicros,
} from "@/lib/billing/platform-owner-starter-default";
import { test } from "@/test-utils/db-guard";
import { createTestUser } from "@/test-utils/fixtures";
import { holdPlatformBillingSettings } from "@/test-utils/platform-billing-settings-lock";

holdPlatformBillingSettings();

test("platform owner starter default falls back to 0 without a DB row", async () => {
  await db
    .delete(platformBillingSettings)
    .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));

  const prior = process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS;
  process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS = "1000000";
  try {
    const resolved = await resolvePlatformOwnerStarterDefault();
    assert.equal(resolved.ownerStarterIncludedUsdMicros, "0");
    assert.equal(resolved.ownerStarterPlanName, "Owner Sandbox Starter");
    assert.equal(resolved.source, "fallback");
  } finally {
    if (prior === undefined) {
      delete process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS;
    } else {
      process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS = prior;
    }
  }
});

test("platform owner starter default prefers DB over env", async (t) => {
  const adminId = await createTestUser({ role: "admin" });
  const prior = process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS;
  process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS = "1000000";

  t.after(async () => {
    if (prior === undefined) {
      delete process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS;
    } else {
      process.env.OPENMETER_DEFAULT_STARTER_INCLUDED_USD_MICROS = prior;
    }
    await db
      .delete(platformBillingSettings)
      .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
    await db.delete(users).where(eq(users.id, adminId));
  });

  const saved = await setPlatformOwnerStarterIncludedUsdMicros({
    ownerStarterIncludedUsdMicros: "25000000",
    ownerStarterPlanName: "Developer Free Tier",
    updatedBy: ` ${adminId} `,
  });
  assert.equal(saved.source, "db");
  assert.equal(saved.ownerStarterIncludedUsdMicros, "25000000");
  assert.equal(saved.ownerStarterPlanName, "Developer Free Tier");
  assert.equal(saved.updatedBy, adminId);

  const resolved = await resolvePlatformOwnerStarterDefault();
  assert.equal(resolved.source, "db");
  assert.equal(resolved.ownerStarterIncludedUsdMicros, "25000000");
  assert.equal(resolved.ownerStarterPlanName, "Developer Free Tier");

  const withoutName = await setPlatformOwnerStarterIncludedUsdMicros({
    ownerStarterIncludedUsdMicros: "30000000",
    updatedBy: adminId,
  });
  assert.equal(withoutName.ownerStarterIncludedUsdMicros, "30000000");
  assert.equal(withoutName.ownerStarterPlanName, "Developer Free Tier");
  assert.equal(withoutName.updatedBy, adminId);

  const resolvedAgain = await resolvePlatformOwnerStarterDefault();
  assert.equal(resolvedAgain.ownerStarterIncludedUsdMicros, "30000000");
  assert.equal(resolvedAgain.ownerStarterPlanName, "Developer Free Tier");
});

test("platform owner starter default treats stored 0 as db source", async (t) => {
  const adminId = await createTestUser({ role: "admin" });
  t.after(async () => {
    await db
      .delete(platformBillingSettings)
      .where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
    await db.delete(users).where(eq(users.id, adminId));
  });

  const saved = await setPlatformOwnerStarterIncludedUsdMicros({
    ownerStarterIncludedUsdMicros: "0",
    updatedBy: adminId,
  });
  assert.equal(saved.source, "db");
  assert.equal(saved.ownerStarterIncludedUsdMicros, "0");

  const resolved = await resolvePlatformOwnerStarterDefault();
  assert.equal(resolved.source, "db");
  assert.equal(resolved.ownerStarterIncludedUsdMicros, "0");
});

nodeTest("normalizeOwnerStarterPlanName falls back and rejects overlong names", () => {
  assert.equal(normalizeOwnerStarterPlanName(""), "Owner Sandbox Starter");
  assert.equal(normalizeOwnerStarterPlanName("  Free  Tier  "), "Free Tier");
  assert.throws(
    () => normalizeOwnerStarterPlanName("x".repeat(81)),
    /at most 80/,
  );
});

nodeTest("coerceOwnerStarterPlanName truncates overlong stored names", () => {
  assert.equal(coerceOwnerStarterPlanName(""), "Owner Sandbox Starter");
  assert.equal(coerceOwnerStarterPlanName("x".repeat(81)).length, 80);
});

test("builders' starter credit is $5 until set, and setting it leaves the Owner Starter default alone", async (t) => {
  const adminId = await createTestUser({ role: "admin" });
  t.after(async () => {
    await db.delete(platformBillingSettings).where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
    await db.delete(users).where(eq(users.id, adminId));
  });
  await db.delete(platformBillingSettings).where(eq(platformBillingSettings.id, PLATFORM_BILLING_SETTINGS_ID));
  assert.deepEqual(await resolveBuilderStarterCredit(), {
    builderStarterCreditUsdMicros: DEFAULT_BUILDER_STARTER_CREDIT_USD_MICROS,
    source: "fallback",
  });
  assert.equal(DEFAULT_BUILDER_STARTER_CREDIT_USD_MICROS, 5_000_000n);

  // With no row yet, the Owner Starter default stays what it was without one.
  await setBuilderStarterCredit({ builderStarterCreditUsdMicros: "2500000", updatedBy: adminId });
  assert.deepEqual(await resolveBuilderStarterCredit(), { builderStarterCreditUsdMicros: 2_500_000n, source: "db" });
  assert.equal((await resolvePlatformOwnerStarterDefault()).ownerStarterIncludedUsdMicros, "0");

  await setPlatformOwnerStarterIncludedUsdMicros({ ownerStarterIncludedUsdMicros: "7000000", updatedBy: adminId });
  await setBuilderStarterCredit({ builderStarterCreditUsdMicros: "0", updatedBy: adminId });
  assert.equal((await resolveBuilderStarterCredit()).builderStarterCreditUsdMicros, 0n, "$0 turns it off");
  assert.equal((await resolvePlatformOwnerStarterDefault()).ownerStarterIncludedUsdMicros, "7000000");
  await assert.rejects(setBuilderStarterCredit({ builderStarterCreditUsdMicros: "-1", updatedBy: adminId }), /non-negative/);
});
