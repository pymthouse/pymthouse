import assert from "node:assert/strict";
import test from "node:test";

import type { M4Result, M4WalletReport } from "@/lib/clearinghouse/m4-client";
import { readWalletCoverage } from "@/lib/clearinghouse/management/wallet-coverage";

const report: M4WalletReport = { escrow: [], unspentGrants: [], signer: { ready: true, reason: null } };

function depsAnswering(answer: M4Result<M4WalletReport> | Promise<M4Result<M4WalletReport>>, deadlineMs = 50) {
  return { m4: { getWalletReport: async () => answer }, deadlineMs };
}

test("a report is passed through as given", async () => {
  assert.deepEqual(await readWalletCoverage(depsAnswering({ kind: "applied", value: report })), { kind: "ok", report });
});

test("a clearinghouse with no wallet route is not reported, not unavailable", async () => {
  assert.deepEqual(
    await readWalletCoverage(depsAnswering({ kind: "permanent", status: 404, detail: "HTTP 404: Not Found" })),
    { kind: "not_reported" },
  );
});

test("a refusal, a failure and a late answer are unavailable", async (t) => {
  t.mock.method(console, "warn", () => {});
  const unavailable = { kind: "unavailable" };
  assert.deepEqual(
    await readWalletCoverage(depsAnswering({ kind: "permanent", status: 403, detail: "HTTP 403: forbidden" })),
    unavailable,
  );
  assert.deepEqual(await readWalletCoverage(depsAnswering({ kind: "transient", detail: "HTTP 503" })), unavailable);
  const late = new Promise<M4Result<M4WalletReport>>((resolve) =>
    setTimeout(() => resolve({ kind: "applied", value: report }), 200),
  );
  assert.deepEqual(await readWalletCoverage(depsAnswering(late, 10)), unavailable);
});
