/**
 * Whether a payer's OpenMeter owner wallet has started moving into their builder account: its migration
 * row records when the payer's spend paths closed (`owner_wallet_migrations.quiesced_at`), on any plane.
 *
 * From then the old signer's mint refuses every token that wallet would pay for, whatever app it is for.
 * An app the owner creates later starts on OpenMeter, and the wallet still holds what was moved (its grants
 * are not voided), so refusing by app alone would let it be spent twice. A signer JWT already minted lives
 * SIGNER_JWT_TTL_SECONDS, well inside the migration's quiet period.
 */
import { and, eq, isNotNull } from "drizzle-orm";

import { db } from "@/db/index";
import { ownerWalletMigrations } from "@/db/schema";
import { createAsyncTtlCache, resolveCacheTtlSeconds } from "@/lib/async-ttl-cache";

type Lookup = (payerId: string) => Promise<boolean>;

const cache = createAsyncTtlCache<boolean>({
  ttlSeconds: resolveCacheTtlSeconds("WALLET_MOVE_CACHE_TTL_SECONDS", 30),
});

let lookupForTests: Lookup | null = null;

/** Test-only seam so mint unit tests need no database. */
export function __setWalletMoveStartedForTests(fn: Lookup | null): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__setWalletMoveStartedForTests is only available in test");
  }
  lookupForTests = fn;
}

async function lookup(payerId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: ownerWalletMigrations.id })
    .from(ownerWalletMigrations)
    .where(and(eq(ownerWalletMigrations.payerId, payerId), isNotNull(ownerWalletMigrations.quiescedAt)))
    .limit(1);
  return row !== undefined;
}

/** Cached for hot paths. Throws when it cannot be read, so callers fail closed. */
export async function walletMoveStarted(payerId: string): Promise<boolean> {
  if (lookupForTests) return lookupForTests(payerId);
  const key = payerId.trim();
  if (!key) return false;
  return cache.get(key, () => lookup(key));
}
