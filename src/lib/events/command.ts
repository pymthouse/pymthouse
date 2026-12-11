/**
 * Commands that carry PymtHouse's money flows on (docs/adr-money-events.md).
 *
 * A command is a nudge, never the state: its handler loads the flow's row, runs one step through the flow's
 * engine and decides what follows. So a command may arrive twice, late or early, and do no harm.
 *
 * The envelope (`id`, `type`, `key`) is what the settlement producer verifies and routes on. `key` is the
 * partition key, so every command about one receipt lands in one lane, in order.
 */
import { randomUUID } from "node:crypto";

import type { ReceiptKey } from "@/lib/clearinghouse/receipts";

/** The one command so far: carry a prepaid receipt on. Its subject is the receipt's key. */
export type Command = {
  id: string;
  type: "receipt.advance";
  key: string;
  subject: ReceiptKey;
};

export class InvalidCommand extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCommand";
  }
}

/** A receipt's partition key: one lane per Stripe payment. */
function receiptLane(key: ReceiptKey): string {
  return `receipt:${key.livemode ? "live" : "sbx"}:${key.stripeAccountId}:${key.paymentIntentId}`;
}

export function receiptAdvance(key: ReceiptKey): Command {
  const subject = { livemode: key.livemode, stripeAccountId: key.stripeAccountId, paymentIntentId: key.paymentIntentId };
  return { id: randomUUID(), type: "receipt.advance", key: receiptLane(subject), subject };
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new InvalidCommand(`${field} must be a non-empty string`);
  return value;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidCommand(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Parse a command from its JSON body. Throws {@link InvalidCommand}. */
export function parseCommand(body: string): Command {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new InvalidCommand("body is not JSON");
  }
  const envelope = record(raw, "command");
  const id = text(envelope.id, "id");
  const key = text(envelope.key, "key");
  const subject = record(envelope.subject, "subject");
  if (envelope.type !== "receipt.advance") {
    throw new InvalidCommand(`unknown command type ${JSON.stringify(envelope.type)}`);
  }
  if (typeof subject.livemode !== "boolean") throw new InvalidCommand("subject.livemode must be a boolean");
  return {
    id,
    type: "receipt.advance",
    key,
    subject: {
      livemode: subject.livemode,
      stripeAccountId: text(subject.stripeAccountId, "subject.stripeAccountId"),
      paymentIntentId: text(subject.paymentIntentId, "subject.paymentIntentId"),
    },
  };
}
