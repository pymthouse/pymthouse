import { createHash } from "node:crypto";
import { db } from "@/db/index";
import { oidcSigningKeys } from "@/db/schema";
import { eq, inArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import * as jose from "jose";
import { writeAuditLog } from "@/lib/audit";
import {
  revocationNeedsReplacement,
  rotationGraceSeconds,
  selectExpiredSigningKeys,
  selectTrustedSigningKeys,
} from "@/lib/oidc/signing-key-policy";
import { OIDC_ID_TOKEN_TTL_SECONDS, resolveOidcAccessTokenTtlSeconds } from "@/lib/oidc/ttl";

const KEY_ALGORITHM = "RS256";
const KEY_SIZE = 2048;

/**
 * Longest lifetime of the tokens this app signs with a fixed lifetime: router
 * tokens (at most 1 h), token-exchange tokens (1 h) and ID tokens. Programmatic,
 * signer and DMZ tokens live 15 minutes or less.
 */
const LONGEST_FIXED_TOKEN_LIFETIME_SECONDS = Math.max(3600, OIDC_ID_TOKEN_TTL_SECONDS);

/** RFC 9068 OAuth 2.0 access token JWT `typ` (oauth4webapi / builder-sdk verifyJwt). */
export const ACCESS_TOKEN_JWT_TYP = "at+jwt";

type SigningKeyRow = typeof oidcSigningKeys.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface SigningKeyPair {
  kid: string;
  publicKey: jose.CryptoKey;
  privateKey: jose.CryptoKey;
}

export type SigningKeySummary = {
  kid: string;
  active: boolean;
  createdAt: string;
  rotatedAt: string | null;
};

export async function generateKeyPair(): Promise<{
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
}> {
  const kid = uuidv4();
  const { publicKey, privateKey } = await jose.generateKeyPair(KEY_ALGORITHM, {
    modulusLength: KEY_SIZE,
    extractable: true,
  });

  const publicKeyPem = await jose.exportSPKI(publicKey);
  const privateKeyPem = await jose.exportPKCS8(privateKey);

  return { kid, publicKeyPem, privateKeyPem };
}

/** How long a rotated key stays trusted, from the longest token lifetime it can have signed. */
export function signingKeyGraceSeconds(): number {
  return rotationGraceSeconds(
    Math.max(resolveOidcAccessTokenTtlSeconds(), LONGEST_FIXED_TOKEN_LIFETIME_SECONDS),
  );
}

async function insertSigningKey(executor: Transaction | typeof db): Promise<string> {
  const { kid, publicKeyPem, privateKeyPem } = await generateKeyPair();
  await executor.insert(oidcSigningKeys).values({
    id: uuidv4(),
    kid,
    algorithm: KEY_ALGORITHM,
    publicKeyPem,
    privateKeyPem,
    active: 1,
  });
  return kid;
}

export async function createSigningKey(): Promise<string> {
  return insertSigningKey(db);
}

const keyStateColumns = {
  kid: oidcSigningKeys.kid,
  active: oidcSigningKeys.active,
  createdAt: oidcSigningKeys.createdAt,
  rotatedAt: oidcSigningKeys.rotatedAt,
};

async function loadTrustedSigningKeys(): Promise<SigningKeyRow[]> {
  const rows = await db.select().from(oidcSigningKeys);
  return selectTrustedSigningKeys(rows, Date.now(), signingKeyGraceSeconds());
}

/** Kids of the trusted keys, in publishing order. Cheap: used to notice a rotation or revocation. */
export async function getTrustedSigningKeyIds(): Promise<string[]> {
  const rows = await db.select(keyStateColumns).from(oidcSigningKeys);
  return selectTrustedSigningKeys(rows, Date.now(), signingKeyGraceSeconds()).map((row) => row.kid);
}

/** Every stored key, newest first, for operators. Never includes key material. */
export async function listSigningKeys(): Promise<SigningKeySummary[]> {
  const rows = await db.select(keyStateColumns).from(oidcSigningKeys);
  return rows
    .map((row) => ({ ...row, active: row.active === 1 }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Make a new active key. The previous one stays trusted for the grace period;
 * rotated keys already past it are deleted.
 */
export async function rotateSigningKey(): Promise<string> {
  const now = new Date();
  return db.transaction(async (tx) => {
    await tx
      .update(oidcSigningKeys)
      .set({ active: 0, rotatedAt: now.toISOString() })
      .where(eq(oidcSigningKeys.active, 1));
    const kid = await insertSigningKey(tx);
    const rows = await tx.select(keyStateColumns).from(oidcSigningKeys);
    const expired = selectExpiredSigningKeys(rows, now.getTime(), signingKeyGraceSeconds());
    if (expired.length > 0) {
      await tx.delete(oidcSigningKeys).where(
        inArray(
          oidcSigningKeys.kid,
          expired.map((row) => row.kid),
        ),
      );
    }
    return kid;
  });
}

function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyPem.trim()).digest("hex");
}

/**
 * Stop trusting a key at once: delete it. If no other active key remains, a new
 * one is created in the same transaction, so the published set is never empty.
 * Verifiers that cache the key set drop it when their cache expires; see
 * docs/oidc-signing-keys.md for how to flush them sooner.
 */
export async function revokeSigningKey(
  kid: string,
): Promise<{ revokedKid: string; activeKid: string }> {
  const result = await db.transaction(async (tx) => {
    const rows = await tx.select().from(oidcSigningKeys);
    const target = rows.find((row) => row.kid === kid);
    if (!target) {
      throw new Error(`No signing key with kid ${kid}`);
    }
    const remaining = rows.filter((row) => row.kid !== kid);
    const activeKid = revocationNeedsReplacement(rows, kid)
      ? await insertSigningKey(tx)
      : selectTrustedSigningKeys(remaining, Date.now(), signingKeyGraceSeconds())[0].kid;
    await tx.delete(oidcSigningKeys).where(eq(oidcSigningKeys.kid, kid));
    return { activeKid, fingerprint: publicKeyFingerprint(target.publicKeyPem) };
  });

  await writeAuditLog({
    action: "oidc_signing_key_revoked",
    status: "success",
    metadata: { kid, publicKeySha256: result.fingerprint, activeKid: result.activeKid },
  });

  return { revokedKid: kid, activeKid: result.activeKid };
}

export async function getActiveSigningKey(): Promise<SigningKeyPair | null> {
  const [key] = await loadTrustedSigningKeys();
  if (!key) return null;
  if (key.active !== 1) return null;

  const publicKey = await jose.importSPKI(key.publicKeyPem, KEY_ALGORITHM);
  const privateKey = await jose.importPKCS8(key.privateKeyPem, KEY_ALGORITHM);

  return {
    kid: key.kid,
    publicKey,
    privateKey,
  };
}

export async function ensureSigningKey(): Promise<SigningKeyPair> {
  let keyPair = await getActiveSigningKey();
  if (!keyPair) {
    await createSigningKey();
    keyPair = await getActiveSigningKey();
  }
  if (!keyPair) {
    throw new Error("Failed to create or retrieve signing key");
  }
  return keyPair;
}

function toPublishedJwk(jwk: jose.JWK, kid: string): jose.JWK {
  return { ...jwk, kid, alg: KEY_ALGORITHM, use: "sig" };
}

/** Public keys of the trusted keys, active key first. */
export async function getPublicJWKS(): Promise<jose.JSONWebKeySet> {
  const keys = await loadTrustedSigningKeys();
  const jwks = await Promise.all(
    keys.map(async (key) =>
      toPublishedJwk(
        await jose.exportJWK(await jose.importSPKI(key.publicKeyPem, KEY_ALGORITHM)),
        key.kid,
      ),
    ),
  );
  return { keys: jwks };
}

/**
 * Private JWKs of the trusted keys, active key first, for node-oidc-provider's
 * keystore: it signs with the first and publishes the public halves. Creates
 * the first key if there is none.
 */
export async function getTrustedSigningJwks(): Promise<{ keys: jose.JWK[] }> {
  await ensureSigningKey();
  const keys = await loadTrustedSigningKeys();
  const jwks = await Promise.all(
    keys.map(async (key) =>
      toPublishedJwk(
        await jose.exportJWK(
          await jose.importPKCS8(key.privateKeyPem, KEY_ALGORITHM, { extractable: true }),
        ),
        key.kid,
      ),
    ),
  );
  return { keys: jwks };
}
