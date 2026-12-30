import postgres from "postgres";

import { test } from "@/test-utils/db-guard";

/** State that tests change for the whole database, with its advisory lock key. */
const LOCK_KEYS = {
  /** The singleton `platform_billing_settings` row. */
  platformBillingSettings: 720_731,
  /** Agent registration challenges and rate limits, which tests clear entirely. */
  networkAgentRegister: 720_732,
} as const;

const hasDatabase =
  Boolean(process.env.DATABASE_URL) && process.env.PYMTHOUSE_TEST_DATABASE_URL_UNSET !== "1";

/**
 * Hold shared state for this test file. Test files run in separate processes against one database, so files that
 * change the same state take turns. The locks belong to a database session, so they are freed if the process dies.
 * They are always taken in key order, so two files cannot block each other.
 */
export function holdSharedState(...names: Array<keyof typeof LOCK_KEYS>): void {
  const keys = names.map((name) => LOCK_KEYS[name]).sort((a, b) => a - b);
  let client: postgres.Sql | undefined;
  let connection: postgres.ReservedSql | undefined;
  test.before(async () => {
    if (!hasDatabase) return;
    client = postgres(process.env.DATABASE_URL as string, {
      max: 1,
      onnotice: () => undefined,
    });
    connection = await client.reserve();
    for (const key of keys) await connection`select pg_advisory_lock(${key})`;
  });
  test.after(async () => {
    if (!connection) return;
    for (const key of keys) await connection`select pg_advisory_unlock(${key})`;
    connection.release();
    await client?.end({ timeout: 5 });
    client = undefined;
  });
}
