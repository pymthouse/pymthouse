import assert from "node:assert/strict";

import { and, eq, inArray, like } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";

import { db } from "@/db/index";
import { authAuditLog, oidcSigningKeys } from "@/db/schema";
import {
  ensureSigningKey,
  generateKeyPair,
  getPublicJWKS,
  getTrustedSigningKeyIds,
  revokeSigningKey,
  signingKeyGraceSeconds,
} from "@/lib/oidc/jwks";
import { test } from "@/test-utils/db-guard";

/**
 * These tests only add and remove rotated keys of their own. Other test files
 * sign with the active key concurrently, so it is never rotated or revoked here.
 */
async function insertRotatedKey(rotatedSecondsAgo: number): Promise<string> {
  const { kid, publicKeyPem, privateKeyPem } = await generateKeyPair();
  await db.insert(oidcSigningKeys).values({
    id: uuidv4(),
    kid,
    algorithm: "RS256",
    publicKeyPem,
    privateKeyPem,
    active: 0,
    createdAt: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(),
    rotatedAt: new Date(Date.now() - rotatedSecondsAgo * 1000).toISOString(),
  });
  return kid;
}

test("the JWKS publishes the active key first and rotated keys only within their grace period", async (t) => {
  const active = await ensureSigningKey();
  const recent = await insertRotatedKey(60);
  const expired = await insertRotatedKey(signingKeyGraceSeconds() + 60);
  t.after(() => db.delete(oidcSigningKeys).where(inArray(oidcSigningKeys.kid, [recent, expired])));

  const kids = (await getPublicJWKS()).keys.map((key) => key.kid);
  assert.equal(kids[0], active.kid);
  assert.ok(kids.includes(recent));
  assert.ok(!kids.includes(expired));
  assert.deepEqual(await getTrustedSigningKeyIds(), kids);
});

test("revoking a key deletes it, unpublishes it and records its fingerprint", async (t) => {
  const active = await ensureSigningKey();
  const kid = await insertRotatedKey(60);
  t.after(async () => {
    await db.delete(oidcSigningKeys).where(eq(oidcSigningKeys.kid, kid));
    await db
      .delete(authAuditLog)
      .where(and(eq(authAuditLog.action, "oidc_signing_key_revoked"), like(authAuditLog.metadata, `%${kid}%`)));
  });

  const result = await revokeSigningKey(kid);

  assert.deepEqual(result, { revokedKid: kid, activeKid: active.kid });
  assert.deepEqual(await db.select().from(oidcSigningKeys).where(eq(oidcSigningKeys.kid, kid)), []);
  assert.ok(!(await getPublicJWKS()).keys.some((key) => key.kid === kid));

  const audit = await db
    .select()
    .from(authAuditLog)
    .where(eq(authAuditLog.action, "oidc_signing_key_revoked"));
  const entry = audit
    .map((row) => JSON.parse(row.metadata ?? "{}") as Record<string, unknown>)
    .find((metadata) => metadata.kid === kid);
  assert.ok(entry);
  assert.match(String(entry.publicKeySha256), /^[0-9a-f]{64}$/);
  assert.equal(entry.activeKid, active.kid);
});

test("revoking an unknown key fails and changes nothing", async () => {
  const before = await getTrustedSigningKeyIds();
  await assert.rejects(revokeSigningKey(`missing-${uuidv4()}`), /No signing key/);
  assert.deepEqual(await getTrustedSigningKeyIds(), before);
});
