import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  buildOperationRef,
  InvalidOperationRef,
  OPERATION_REF_MAX_LENGTH,
  operationRefPlane,
} from "@/lib/clearinghouse/operation-refs";

test("builds <kind>:v1:<plane>:<scope>:<id> for every kind", () => {
  assert.equal(
    buildOperationRef({ kind: "prepaid-grant", plane: "live", scope: "acct_1Abc", id: "pi_3Xyz" }),
    "prepaid-grant:v1:live:acct_1Abc:pi_3Xyz",
  );
  assert.equal(
    buildOperationRef({ kind: "prepaid-alloc", plane: "sbx", scope: "acct_1Abc", id: "pi_3Xyz" }),
    "prepaid-alloc:v1:sbx:acct_1Abc:pi_3Xyz",
  );
  assert.equal(
    buildOperationRef({ kind: "owner-grant", plane: "live", scope: "platform", id: "pi_9" }),
    "owner-grant:v1:live:platform:pi_9",
  );
  assert.equal(
    buildOperationRef({ kind: "invoice-grant", plane: "sbx", scope: "om", id: "01JINVOICE" }),
    "invoice-grant:v1:sbx:om:01JINVOICE",
  );
  assert.equal(operationRefPlane(true), "live");
  assert.equal(operationRefPlane(false), "sbx");
});

test("legs of one payment never share a ref", () => {
  const base = { plane: "live" as const, scope: "acct_1", id: "pi_1" };
  const grant = buildOperationRef({ kind: "prepaid-grant", ...base });
  const alloc = buildOperationRef({ kind: "prepaid-alloc", ...base });
  assert.notEqual(grant, alloc);
});

test("a ref over 200 chars falls back to the sha256 base64url form", () => {
  const id = "x".repeat(250);
  const full = `invoice-grant:v1:live:om:${id}`;
  const expected =
    "invoice-grant:v1:h:" +
    createHash("sha256").update(full, "utf8").digest("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const ref = buildOperationRef({ kind: "invoice-grant", plane: "live", scope: "om", id });
  assert.equal(ref, expected);
  assert.ok(ref.length <= OPERATION_REF_MAX_LENGTH);
  assert.doesNotMatch(ref, /[=+/]/);
  // Exactly at the limit stays unhashed.
  const fits = "y".repeat(OPERATION_REF_MAX_LENGTH - "invoice-grant:v1:live:om:".length);
  assert.equal(buildOperationRef({ kind: "invoice-grant", plane: "live", scope: "om", id: fits }).length, 200);
  assert.ok(buildOperationRef({ kind: "invoice-grant", plane: "live", scope: "om", id: fits }).endsWith(fits));
});

test("hashing is deterministic and distinguishes planes", () => {
  const id = "z".repeat(300);
  const a = buildOperationRef({ kind: "prepaid-grant", plane: "live", scope: "acct_1", id });
  assert.equal(a, buildOperationRef({ kind: "prepaid-grant", plane: "live", scope: "acct_1", id }));
  assert.notEqual(a, buildOperationRef({ kind: "prepaid-grant", plane: "sbx", scope: "acct_1", id }));
});

test("rejects components with ':' or control characters, and unknown kinds or planes", () => {
  for (const [scope, id] of [
    ["acct:1", "pi_1"],
    ["acct_1", "pi:1"],
    ["acct_1", "pi_1\n"],
    ["acct\u00001", "pi_1"],
    ["", "pi_1"],
    ["acct_1", ""],
  ]) {
    assert.throws(
      () => buildOperationRef({ kind: "prepaid-grant", plane: "live", scope, id }),
      InvalidOperationRef,
    );
  }
  assert.throws(
    () => buildOperationRef({ kind: "other" as never, plane: "live", scope: "a", id: "b" }),
    InvalidOperationRef,
  );
  assert.throws(
    () => buildOperationRef({ kind: "owner-grant", plane: "test" as never, scope: "a", id: "b" }),
    InvalidOperationRef,
  );
});

test("the 200 limit is measured in UTF-8 bytes, not string length", () => {
  const prefix = "invoice-grant:v1:live:om:";
  // 'é' is one UTF-16 unit but two UTF-8 bytes: this ref fits in 200 chars, not 200 bytes.
  const id = "é".repeat(100); // 100 chars, 200 bytes
  const full = `${prefix}${id}`;
  assert.ok(full.length <= OPERATION_REF_MAX_LENGTH);
  assert.ok(Buffer.byteLength(full, "utf8") > OPERATION_REF_MAX_LENGTH);
  const expected =
    "invoice-grant:v1:h:" +
    createHash("sha256").update(full, "utf8").digest("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  assert.equal(buildOperationRef({ kind: "invoice-grant", plane: "live", scope: "om", id }), expected);
});
