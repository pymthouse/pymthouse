/**
 * Operate the OIDC signing keys of the database in DATABASE_URL.
 *
 * Usage:
 *   npx tsx scripts/oidc-signing-keys.ts list
 *   npx tsx scripts/oidc-signing-keys.ts rotate
 *   npx tsx scripts/oidc-signing-keys.ts revoke <kid>
 *
 * `rotate` makes a new active key and keeps the previous one trusted for the
 * grace period. `revoke` deletes a key at once (making a new active key if it
 * was the only one). Prints key IDs only, never key material.
 * See docs/oidc-signing-keys.md.
 */

import "./load-env-first";
import { closeDb } from "../src/db/index";
import {
  listSigningKeys,
  revokeSigningKey,
  rotateSigningKey,
  signingKeyGraceSeconds,
} from "../src/lib/oidc/jwks";

const USAGE = "usage: oidc-signing-keys.ts list | rotate | revoke <kid>";

async function list(): Promise<void> {
  const keys = await listSigningKeys();
  for (const key of keys) {
    const state = key.active ? "active" : `rotated ${key.rotatedAt ?? "(no time)"}`;
    console.log(`${key.kid}  created ${key.createdAt}  ${state}`);
  }
  console.log(`grace period for rotated keys: ${signingKeyGraceSeconds()} s`);
}

async function main(argv: string[]): Promise<void> {
  const [command, kid] = argv;
  switch (command) {
    case "list":
      await list();
      return;
    case "rotate":
      console.log(`active key: ${await rotateSigningKey()}`);
      await list();
      return;
    case "revoke": {
      if (!kid) throw new Error(USAGE);
      const result = await revokeSigningKey(kid);
      console.log(`revoked ${result.revokedKid}; active key: ${result.activeKid}`);
      await list();
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

function run(): void {
  main(process.argv.slice(2))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => closeDb({ timeout: 5 }));
}

run();
