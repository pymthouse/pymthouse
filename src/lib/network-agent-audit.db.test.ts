import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import nodeTest from "node:test";

import { eq } from "drizzle-orm";

import { db } from "@/db/index";
import { apiKeys, appUsers, developerApps } from "@/db/schema";
import { auditNetworkAgents, parseAuditWindow, readOnlyFetch } from "@/lib/network-agent-audit";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";

const agentId = () => `agent:${randomBytes(16).toString("hex")}`;

test("the audit counts agents, keys and credit, and changes nothing", async (t) => {
  const app = await seedDeveloperAppWithClient();
  t.after(async () => {
    await db.delete(apiKeys).where(eq(apiKeys.clientId, app.clientId));
    await db.delete(appUsers).where(eq(appUsers.clientId, app.clientId));
    await cleanupTestApp(app);
  });
  const seed = async (externalUserId: string, createdAt: string, keys: string[], status = "active") => {
    const id = randomUUID();
    await db.insert(appUsers).values({ id, clientId: app.clientId, externalUserId, createdAt, status });
    for (const keyStatus of keys) {
      await db.insert(apiKeys).values({
        id: randomUUID(),
        keyHash: randomUUID(),
        clientId: app.clientId,
        appUserId: id,
        status: keyStatus,
      });
    }
    return externalUserId;
  };
  const early = await seed(agentId(), "2026-01-01T23:59:59.999Z", ["active"]);
  const first = await seed(agentId(), "2026-01-02T00:00:00.000Z", ["active", "active", "revoked"]);
  const disabled = await seed(agentId(), "2026-01-02T12:00:00.000Z", [], "inactive");
  const atEnd = await seed(agentId(), "2026-01-03T00:00:00.000Z", ["active"]);
  const account = await seed(`user-${randomUUID()}`, "2026-01-02T01:00:00.000Z", ["active"]);
  const snapshot = async () => ({
    users: await db.select().from(appUsers).where(eq(appUsers.clientId, app.clientId)).orderBy(appUsers.id),
    keys: await db.select().from(apiKeys).where(eq(apiKeys.clientId, app.clientId)).orderBy(apiKeys.id),
  });
  const before = await snapshot();

  await withTemporaryPlatformDefault(app.clientId, async () => {
    const read: string[] = [];
    const audit = await auditNetworkAgents({
      window: parseAuditWindow("2026-01-02", "2026-01-03"),
      readBilling: async (id) => {
        read.push(id);
        if (id === early) return { planKeys: ["starter"], includedUsdMicros: 5_000_000n, prepaidUsdMicros: 0n };
        if (id === first) return { planKeys: [], includedUsdMicros: 0n, prepaidUsdMicros: 2_000_000n };
        if (id === atEnd) throw new Error("unreachable");
        return null;
      },
    });
    assert.deepEqual(read, [early, first, disabled, atEnd]);
    assert.ok(!read.includes(account), "accounts are not agents");
    assert.deepEqual(audit.rows.map((row) => row.inWindow), [false, true, true, false]);
    assert.deepEqual(audit.rows.map((row) => row.activeKeys), [1, 2, 0, 1]);
    assert.equal(audit.rows[2]?.billing, "none");
    assert.equal(audit.rows[3]?.billing, "unknown");
    assert.deepEqual(audit.totals, {
      agents: 4,
      agentsToDisable: 1,
      keysToRevoke: 2,
      agentsWithCredit: 2,
      includedUsdMicros: 5_000_000n,
      prepaidUsdMicros: 2_000_000n,
      billingUnknown: 1,
    });

    const noWindow = await auditNetworkAgents({ window: null, readBilling: async () => null });
    assert.equal(noWindow.totals.agentsToDisable, 0);
    assert.equal(noWindow.totals.keysToRevoke, 0);
    assert.equal(noWindow.creditInClearinghouse, false);

    await db.update(developerApps).set({ balanceAuthority: "m4" }).where(eq(developerApps.id, app.clientId));
    const moved = await auditNetworkAgents({ window: null, readBilling: async () => null });
    assert.equal(moved.creditInClearinghouse, true, "the report says OpenMeter credit is not what agents spend");
  });
  assert.deepEqual(await snapshot(), before);
});

nodeTest("the window needs two ordered dates, or none", () => {
  assert.equal(parseAuditWindow(undefined, undefined), null);
  assert.throws(() => parseAuditWindow("2026-01-02", undefined), /ISO dates/);
  assert.throws(() => parseAuditWindow("soon", "2026-01-03"), /ISO dates/);
  assert.throws(() => parseAuditWindow("2026-01-03", "2026-01-03"), /before/);
});

nodeTest("readOnlyFetch lets reads through and refuses everything else", async () => {
  const sent: string[] = [];
  const guarded = readOnlyFetch(async (input) => {
    sent.push(input instanceof Request ? input.url : String(input));
    return new Response("ok");
  });
  await guarded("https://example.test/a");
  await guarded(new Request("https://example.test/b"));
  for (const method of ["POST", "put", "PATCH", "DELETE"]) {
    await assert.rejects(guarded("https://example.test/c", { method }), /Refused/);
  }
  await assert.rejects(guarded(new Request("https://example.test/d", { method: "POST" })), /Refused/);
  assert.deepEqual(sent, ["https://example.test/a", "https://example.test/b"]);
});
