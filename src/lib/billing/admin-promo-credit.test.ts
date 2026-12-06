import assert from "node:assert/strict";
import test from "node:test";

import { adminPromoCreditResponse, type AdminPromoCreditDeps } from "@/lib/billing/admin-promo-credit";
import { PlatformGrantError, type PromoDraw } from "@/lib/clearinghouse/platform-grant";
import type { PromoEntry } from "@/lib/clearinghouse/platform-promo-ledger";

const INPUT = {
  adminId: "admin_1",
  clientId: "app_default",
  payerId: "builder_1",
  amountUsdMicros: 5_000_000n,
  note: "Goodwill",
  key: "k1",
  auditMetadata: { ownerUserId: "builder_1", source: "manual" },
};

function arrange(draw: (d: PromoDraw) => Promise<PromoEntry>) {
  const audits: { status: string; metadata?: Record<string, unknown> }[] = [];
  const draws: PromoDraw[] = [];
  const deps: AdminPromoCreditDeps = {
    draw: async (d) => {
      draws.push(d);
      return draw(d);
    },
    audit: async (entry) => {
      audits.push({ status: entry.status, metadata: entry.metadata as Record<string, unknown> });
    },
  };
  return { deps, audits, draws };
}

test("an admin credit draws promo for the payer and answers the ledger entry, audited", async () => {
  const { deps, audits, draws } = arrange(async (d) => ({
    id: "entry_1",
    livemode: true,
    kind: "credit",
    payerId: d.payerId,
    amountUsdMicros: d.amountUsdMicros,
    operationRef: "promo-alloc:v1:live:credit:x",
    status: "applied",
    note: "Goodwill",
    createdBy: "admin_1",
    lastError: null,
    createdAt: new Date("2026-12-06T12:00:00Z"),
  }));
  const response = await adminPromoCreditResponse(INPUT, deps);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    clientId: "app_default",
    rail: "platform_promo",
    id: "entry_1",
    livemode: true,
    kind: "credit",
    payerId: "builder_1",
    amountUsdMicros: "5000000",
    status: "applied",
    note: "Goodwill",
    createdAt: "2026-12-06T12:00:00.000Z",
  });
  assert.deepEqual(draws, [{ kind: "credit", payerId: "builder_1", amountUsdMicros: 5_000_000n, key: "k1", note: "Goodwill", adminId: "admin_1" }]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].status, "success");
  assert.equal(audits[0].metadata?.rail, "platform_promo");
});

test("a refused admin credit is a problem response with its code, and is audited as an error", async () => {
  const { deps, audits } = arrange(async () => {
    throw new PlatformGrantError("insufficient_promo", "fund it first");
  });
  const response = await adminPromoCreditResponse(INPUT, deps);
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("Content-Type"), "application/problem+json");
  const body = (await response.json()) as { code: string; type: string };
  assert.equal(body.code, "insufficient_promo");
  assert.equal(body.type, "https://pymthouse.com/problems/platform-grant-insufficient-promo");
  assert.deepEqual(audits.map((a) => a.status), ["error"]);

  const broken = arrange(async () => {
    throw new Error("db down");
  });
  await assert.rejects(adminPromoCreditResponse(INPUT, broken.deps), /db down/);
  assert.deepEqual(broken.audits.map((a) => a.status), ["error"]);
});
