/**
 * M4 operation references (SHARED CONTRACT — settlement builds the same refs).
 *
 *   <kind>:v1:<plane>:<scope>:<id>
 *   kind  ∈ prepaid-grant | prepaid-alloc | owner-grant | invoice-grant | promo-grant | promo-alloc
 *           | migration-grant | migration-alloc
 *   plane ∈ live | sbx
 *   prepaid-*, owner-grant: scope = Stripe connected account id (acct_…) or
 *                           "platform"; id = PaymentIntent id (pi_…)
 *   invoice-grant:          scope = "om"; id = OpenMeter invoice id
 *   promo-grant:            scope = "platform"; id = the platform promo ledger entry's key
 *   promo-alloc:            scope = "starter" (id = the builder), "credit" (id = the entry's key) or
 *                           "migration" (id = the owner wallet migration's row id; PymtHouse only)
 *   migration-*:            scope = "om"; id = the row id of an owner wallet migration or an app
 *                           user balance migration, UUIDs (PymtHouse only: settlement never builds these)
 *   If the ref exceeds 200 UTF-8 bytes:
 *     <kind>:v1:h:<base64url-no-padding(sha256(utf8(full unhashed ref)))>
 *
 * M4's operation ledger keys a command by (caller tenant, caller actor,
 * operation_ref). Every leg runs as the one clearinghouse admin, so each leg
 * needs its own kind: reusing one ref across legs is an OperationConflict.
 * A ref is derived only from the payment's identity, never from mutable app
 * or route state, so every replay sends the same ref.
 */
import { createHash } from "node:crypto";

export const OPERATION_REF_KINDS = [
  "prepaid-grant",
  "prepaid-alloc",
  "owner-grant",
  "invoice-grant",
  "promo-grant",
  "promo-alloc",
  "migration-grant",
  "migration-alloc",
] as const;
export type OperationRefKind = (typeof OPERATION_REF_KINDS)[number];
export type OperationRefPlane = "live" | "sbx";

/** Limit on a ref, measured in UTF-8 bytes (M4 StoredText allows 200 chars; bytes is stricter). */
export const OPERATION_REF_MAX_LENGTH = 200;
const VERSION = "v1";

export class InvalidOperationRef extends Error {}

export function operationRefPlane(livemode: boolean): OperationRefPlane {
  return livemode ? "live" : "sbx";
}

function component(name: string, value: string): string {
  if (!value || value.includes(":") || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw new InvalidOperationRef(`Invalid operation ref ${name}`);
  }
  return value;
}

/** Node's `base64url` encoding is RFC 4648 §5 without padding. */
function base64UrlNoPadding(bytes: Buffer): string {
  return bytes.toString("base64url");
}

export function buildOperationRef(input: {
  kind: OperationRefKind;
  plane: OperationRefPlane;
  scope: string;
  id: string;
}): string {
  if (!OPERATION_REF_KINDS.includes(input.kind)) {
    throw new InvalidOperationRef("Invalid operation ref kind");
  }
  if (input.plane !== "live" && input.plane !== "sbx") {
    throw new InvalidOperationRef("Invalid operation ref plane");
  }
  const full = [
    input.kind,
    VERSION,
    input.plane,
    component("scope", input.scope),
    component("id", input.id),
  ].join(":");
  if (Buffer.byteLength(full, "utf8") <= OPERATION_REF_MAX_LENGTH) {
    return full;
  }
  const digest = createHash("sha256").update(full, "utf8").digest();
  return `${input.kind}:${VERSION}:h:${base64UrlNoPadding(digest)}`;
}
