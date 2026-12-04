# OIDC signing keys

PymtHouse signs ID tokens, access tokens and machine tokens with RS256 keys stored in `oidc_signing_keys`.
`src/lib/oidc/jwks.ts` is the only code that reads that table. `src/lib/oidc/signing-key-policy.ts` decides
which keys are trusted.

## Which keys are trusted

| Key | Signs | Published in JWKS and accepted |
| --- | --- | --- |
| Active | Yes | Yes, first in the set |
| Rotated, within the grace period | No | Yes, after the active key |
| Rotated, past the grace period | No | No; the next rotation deletes it |
| Revoked | No | No; it is deleted |

The grace period is the longest lifetime of a token these keys sign, plus five minutes for clock skew:
`max(OIDC_ACCESS_TOKEN_TTL_SECONDS, 1 h) + 5 min`. `npx tsx scripts/oidc-signing-keys.ts list` prints it.

The active key is always first, because the signer-DMZ reads only the first RSA key of the set.

## Rotate (routine)

```sh
DATABASE_URL=… npx tsx scripts/oidc-signing-keys.ts rotate
```

A new key becomes active. Tokens signed by the previous key keep verifying until the grace period ends; after
that the previous key is unpublished, and the next rotation deletes it. Nobody is signed out.

## Revoke (a key is exposed)

```sh
DATABASE_URL=… npx tsx scripts/oidc-signing-keys.ts revoke <kid>
```

The key is deleted at once. If it was the active key, a new one is created in the same transaction, so the
published set is never empty. Every token it signed stops verifying, so users and partner apps sign in again.
The revocation is written to `auth_audit_log` (`oidc_signing_key_revoked`, with the key's SHA-256 fingerprint).

Run it against every database that holds the key. A database branched from another holds the other's keys.

### Flushing verifiers

A revoked key stays trusted wherever the key set is cached, until that cache expires:

| Verifier | Cache | To drop the key sooner |
| --- | --- | --- |
| PymtHouse OIDC provider (serves `/api/v1/oidc/jwks`) | Rechecked every 60 s | Nothing |
| Remote-signer webhook | 5 min, or on an unknown `kid` | Redeploy PymtHouse |
| Signer-DMZ | Refreshed every 15 min; a failed refresh keeps the old key | Restart the DMZ on its running build |
| Other services that verify PymtHouse tokens through its JWKS | Their own | Restart them |

Then check the published set: `curl -s https://<host>/api/v1/oidc/jwks | jq -r '.keys[].kid'` must not list the
revoked `kid`.
