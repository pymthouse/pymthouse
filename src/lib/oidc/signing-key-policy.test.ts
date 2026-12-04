import assert from "node:assert/strict";
import { test } from "node:test";

import {
  revocationNeedsReplacement,
  rotationGraceSeconds,
  selectExpiredSigningKeys,
  selectTrustedSigningKeys,
  SIGNING_KEY_CLOCK_SKEW_SECONDS,
  type SigningKeyRecord,
} from "@/lib/oidc/signing-key-policy";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const GRACE = 3600;

function key(kid: string, active: number, createdAt: string, rotatedAt: string | null = null): SigningKeyRecord {
  return { kid, active, createdAt, rotatedAt };
}

const activeNew = key("active-new", 1, "2026-12-04T11:00:00.000Z");
const activeOld = key("active-old", 1, "2026-12-01T00:00:00.000Z");
const rotatedRecent = key("rotated-recent", 0, "2026-11-01T00:00:00.000Z", "2026-12-04T11:30:00.000Z");
const rotatedEarlier = key("rotated-earlier", 0, "2026-11-02T00:00:00.000Z", "2026-12-04T11:10:00.000Z");
const rotatedExpired = key("rotated-expired", 0, "2026-10-01T00:00:00.000Z", "2026-12-04T10:59:59.000Z");
const rotatedNoTime = key("rotated-no-time", 0, "2026-10-02T00:00:00.000Z", null);

test("the grace period is the longest token lifetime plus clock skew", () => {
  assert.equal(rotationGraceSeconds(3600), 3600 + SIGNING_KEY_CLOCK_SKEW_SECONDS);
});

test("active keys come first, newest first, then rotated keys still in their grace period", () => {
  const trusted = selectTrustedSigningKeys(
    [rotatedEarlier, activeOld, rotatedExpired, rotatedRecent, activeNew, rotatedNoTime],
    NOW,
    GRACE,
  );
  assert.deepEqual(
    trusted.map((row) => row.kid),
    ["active-new", "active-old", "rotated-recent", "rotated-earlier"],
  );
});

test("a rotated key stops being trusted when its grace period ends", () => {
  const rotatedAt = Date.parse(rotatedRecent.rotatedAt ?? "");
  assert.equal(selectTrustedSigningKeys([rotatedRecent], rotatedAt + GRACE * 1000 - 1, GRACE).length, 1);
  assert.equal(selectTrustedSigningKeys([rotatedRecent], rotatedAt + GRACE * 1000, GRACE).length, 0);
});

test("a rotated key without a rotation time is never trusted", () => {
  assert.deepEqual(selectTrustedSigningKeys([rotatedNoTime], NOW, GRACE), []);
});

test("expired keys are the rotated keys outside their grace period, never active ones", () => {
  assert.deepEqual(
    selectExpiredSigningKeys([activeNew, rotatedRecent, rotatedExpired, rotatedNoTime], NOW, GRACE).map(
      (row) => row.kid,
    ),
    ["rotated-expired", "rotated-no-time"],
  );
});

test("revoking the only active key needs a replacement; revoking anything else does not", () => {
  assert.equal(revocationNeedsReplacement([activeNew, rotatedRecent], "active-new"), true);
  assert.equal(revocationNeedsReplacement([activeNew, rotatedRecent], "rotated-recent"), false);
  assert.equal(revocationNeedsReplacement([activeNew, activeOld], "active-new"), false);
  assert.equal(revocationNeedsReplacement([rotatedRecent], "rotated-recent"), true);
});
