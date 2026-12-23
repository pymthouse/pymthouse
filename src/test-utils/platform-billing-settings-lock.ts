import type postgres from "postgres";

import { postgresClient } from "@/db/index";
import { test } from "@/test-utils/db-guard";

const LOCK_KEY = 720_731;
const hasDatabase =
  Boolean(process.env.DATABASE_URL) && process.env.PYMTHOUSE_TEST_DATABASE_URL_UNSET !== "1";

/**
 * Hold the singleton `platform_billing_settings` row for this test file. Test files run in separate processes
 * against one database, so files that write the row take turns. The lock belongs to a database session, so it is
 * freed if the process dies.
 */
export function holdPlatformBillingSettings(): void {
  let connection: postgres.ReservedSql | undefined;
  test.before(async () => {
    if (!hasDatabase) return;
    connection = await postgresClient.reserve();
    await connection`select pg_advisory_lock(${LOCK_KEY})`;
  });
  test.after(async () => {
    if (!connection) return;
    await connection`select pg_advisory_unlock(${LOCK_KEY})`;
    connection.release();
  });
}
