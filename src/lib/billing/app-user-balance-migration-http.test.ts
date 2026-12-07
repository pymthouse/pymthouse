import assert from "node:assert/strict";
import test from "node:test";

import {
  appUserBalanceMigrationResponse,
  appUserBalanceMigrationResultJson,
} from "@/lib/billing/app-user-balance-migration-http";

const READ = {
  kind: "read" as const,
  balanceUsdMicros: 9n,
  paidUsdMicros: 7n,
  freeUsdMicros: 2n,
  pendingUsdMicros: 0n,
  unknownGrantNames: [],
};

test("a preview shows the credit now next to the move's frozen figures, when there is a move", () => {
  const migration = {
    id: "aum_1",
    appId: "app_1",
    externalUserId: "user_1",
    status: "completed" as const,
    paidUsdMicros: 5n,
    freeUsdMicros: null,
    lastError: null,
  };
  assert.deepEqual(appUserBalanceMigrationResultJson({ status: "preview", wallet: READ, migration }), {
    status: "preview",
    wallet: {
      kind: "read",
      unknownGrantNames: [],
      balanceUsdMicros: "9",
      paidUsdMicros: "7",
      freeUsdMicros: "2",
      pendingUsdMicros: "0",
    },
    migration: { ...migration, paidUsdMicros: "5", freeUsdMicros: null },
  });
  const before = appUserBalanceMigrationResultJson({ status: "preview", wallet: { kind: "none" }, migration: null });
  assert.deepEqual(before, { status: "preview", wallet: { kind: "none" }, migration: null });
});

test("a blocked move answers 409, or 404 for an unknown app; every other answer is a 200", async () => {
  const statusOf = (result: Parameters<typeof appUserBalanceMigrationResponse>[0]) =>
    appUserBalanceMigrationResponse(result).status;
  assert.equal(statusOf({ status: "blocked", reason: "not_found" }), 404);
  assert.equal(statusOf({ status: "blocked", reason: "app_not_moved" }), 409);
  assert.equal(statusOf({ status: "waiting", reason: "quiet_period", until: null }), 200);
  const waiting = await appUserBalanceMigrationResponse({
    status: "waiting",
    reason: "quiet_period",
    until: new Date("2026-12-07T03:15:00Z"),
  }).json();
  assert.deepEqual(waiting, { status: "waiting", reason: "quiet_period", until: "2026-12-07T03:15:00.000Z" });
});
