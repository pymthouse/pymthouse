import assert from "node:assert/strict";
import test from "node:test";

import { carryOnMigrations, type MigrationRunDeps } from "@/lib/clearinghouse/migration-runner";

const page = (statuses: string[], next: string | null) => ({
  results: statuses.map((status) => ({ result: { status } })),
  next,
});

test("every page of apps, then of users, is carried on; statuses are counted and every parked move reported", async () => {
  const asked: string[] = [];
  const deps: MigrationRunDeps = {
    apps: async ({ after }) => {
      asked.push(`apps:${after}`);
      return after === null ? page(["completed", "retry"], "app_2") : page(["completed"], null);
    },
    users: async ({ after }) => {
      asked.push(`users:${after}`);
      return after === null ? page(["waiting", "needs_operator"], "u_2") : page(["completed", "needs_operator"], null);
    },
    parked: async () => 5,
    nowMs: () => 0,
  };
  const summary = await carryOnMigrations({ budgetMs: 1000 }, deps);
  assert.deepEqual(asked, ["apps:null", "apps:app_2", "users:null", "users:u_2"]);
  assert.deepEqual(summary, {
    apps: { completed: 2, retry: 1 },
    users: { waiting: 1, needs_operator: 2, completed: 1 },
    needsOperator: 5,
    finished: true,
  });
});

test("a run stops at its time budget and says it did not finish", async () => {
  let now = 0;
  const deps: MigrationRunDeps = {
    apps: async () => {
      now += 600;
      return page(["retry"], "next");
    },
    users: async () => assert.fail("no time left for users"),
    parked: async () => 0,
    nowMs: () => now,
  };
  const summary = await carryOnMigrations({ budgetMs: 1000 }, deps);
  assert.deepEqual([summary.apps, summary.finished], [{ retry: 2 }, false]);
});
