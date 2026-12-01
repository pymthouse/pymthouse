import assert from "node:assert/strict";
import test from "node:test";

import { migrationHash, planMigrations } from "@/db/migration-plan";

const journal = [
  { tag: "0001_init", when: 100, hash: "h1" },
  { tag: "0002_users", when: 200, hash: "h2" },
  { tag: "0003_apps", when: 300, hash: "h3" },
];
const tags = (entries: { tag: string }[]) => entries.map((entry) => entry.tag);

test("the hash is the SHA-256 of the SQL text, as Drizzle records it", () => {
  assert.equal(
    migrationHash("select 1;"),
    "354b7196c9ba5fb4b21cf615bb6ec4cd5c07503c34229feef033fc081a8c03f4",
  );
});

test("an empty database gets every journal entry", () => {
  const plan = planMigrations(journal, []);
  assert.equal(plan.sharedUpTo, null);
  assert.equal(plan.newestApplied, null);
  assert.deepEqual(tags(plan.pending), ["0001_init", "0002_users", "0003_apps"]);
  assert.deepEqual(plan.stranded, []);
  assert.deepEqual(plan.foreign, []);
});

test("entries newer than everything applied are pending", () => {
  const plan = planMigrations(journal, [
    { createdAt: 100, hash: "h1" },
    { createdAt: 200, hash: "h2" },
  ]);
  assert.equal(plan.sharedUpTo, 200);
  assert.deepEqual(tags(plan.pending), ["0003_apps"]);
  assert.deepEqual(plan.stranded, []);
  assert.deepEqual(plan.history, []);
});

test("another branch's newer migration strands an older unapplied one", () => {
  const plan = planMigrations(journal, [
    { createdAt: 100, hash: "h1" },
    { createdAt: 250, hash: "other-branch" },
  ]);
  assert.equal(plan.sharedUpTo, 100);
  assert.deepEqual(tags(plan.stranded), ["0002_users"]);
  assert.deepEqual(tags(plan.pending), ["0003_apps"]);
  assert.deepEqual(plan.foreign, [{ createdAt: 250, hash: "other-branch" }]);
});

test("another branch's migration at the same when strands this one", () => {
  const plan = planMigrations(journal, [
    { createdAt: 100, hash: "h1" },
    { createdAt: 200, hash: "h2" },
    { createdAt: 300, hash: "other-branch" },
  ]);
  assert.deepEqual(tags(plan.stranded), ["0003_apps"]);
  assert.deepEqual(plan.pending, []);
  assert.deepEqual(plan.foreign, [{ createdAt: 300, hash: "other-branch" }]);
});

test("a migration edited after it was applied is stranded", () => {
  const plan = planMigrations(journal, [
    { createdAt: 100, hash: "h1" },
    { createdAt: 200, hash: "h2" },
    { createdAt: 300, hash: "h3-before-review" },
  ]);
  assert.deepEqual(tags(plan.stranded), ["0003_apps"]);
});

test("old disagreements below the shared point are history, not stranded", () => {
  const plan = planMigrations(journal, [
    { createdAt: 100, hash: "h1-edited-long-ago" },
    { createdAt: 150, hash: "renumbered" },
    { createdAt: 300, hash: "h3" },
  ]);
  assert.equal(plan.sharedUpTo, 300);
  assert.deepEqual(tags(plan.history), ["0001_init", "0002_users"]);
  assert.deepEqual(plan.stranded, []);
  assert.deepEqual(plan.pending, []);
  assert.deepEqual(plan.foreign, []);
});
