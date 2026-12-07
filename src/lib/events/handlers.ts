/**
 * What each command does (docs/adr-money-events.md, "The PymtHouse worker"). Handlers know the flows and
 * nothing about Kafka: each runs one step through its engine and answers what follows. The worker's plumbing
 * turns that into an acknowledgement, a delay or a retry.
 */
import { RetryableCreditError } from "@/lib/clearinghouse/errors";
import {
  advanceReceipt,
  defaultCreditDeps,
  RECEIPT_LEASE_MS,
  type CreditDeps,
  type CreditOutcome,
} from "@/lib/clearinghouse/prepaid-credit";
import type { PrepaidReceipt, ReceiptKey } from "@/lib/clearinghouse/receipts";
import type { Command, ReceiptAdvance } from "@/lib/events/command";

export type CommandOutcome =
  /** Nothing left for this command. */
  | { status: "done" }
  /** The flow waits on time (a scheduled retry, another delivery's lease): look again at `at`. */
  | { status: "later"; at: Date };

const DONE: CommandOutcome = { status: "done" };
/** How long to wait before looking at a flow that is moving in some other way. */
export const RECHECK_MS = 60_000;

export type CommandHandlerDeps = {
  now: () => Date;
  receipts: {
    get: (key: ReceiptKey) => Promise<PrepaidReceipt | null>;
    claim: (key: ReceiptKey, now: Date, leaseUntil: Date) => Promise<PrepaidReceipt | null>;
    advance: (receipt: PrepaidReceipt) => Promise<CreditOutcome>;
  };
};

const SETTLED_RECEIPT = new Set<PrepaidReceipt["state"]>(["completed", "needs_operator", "held"]);

function inMs(deps: CommandHandlerDeps, ms: number): Date {
  return new Date(deps.now().getTime() + ms);
}

/** When a receipt that is not settled should be looked at again, or null when it may be advanced now. */
function waitFor(receipt: PrepaidReceipt, now: Date): Date | null {
  if (receipt.leaseExpiresAt && receipt.leaseExpiresAt > now) return receipt.leaseExpiresAt;
  if (receipt.state === "retry_due" && receipt.nextAttemptAt && receipt.nextAttemptAt > now) return receipt.nextAttemptAt;
  return null;
}

/**
 * Advance the receipt one step. A scheduled retry waits for its time, one leased by another delivery for its
 * lease, and one that ends `in_progress` is looked at again a minute later.
 */
async function handleReceipt(command: ReceiptAdvance, deps: CommandHandlerDeps): Promise<CommandOutcome> {
  const now = deps.now();
  const receipt = await deps.receipts.get(command.subject);
  if (!receipt || SETTLED_RECEIPT.has(receipt.state)) return DONE;
  const wait = waitFor(receipt, now);
  if (wait) return { status: "later", at: wait };

  const claimed = await deps.receipts.claim(command.subject, now, new Date(now.getTime() + RECEIPT_LEASE_MS));
  if (!claimed) return { status: "later", at: inMs(deps, RECHECK_MS) };
  try {
    const outcome = await deps.receipts.advance(claimed);
    return outcome.status === "in_progress" ? { status: "later", at: inMs(deps, RECHECK_MS) } : DONE;
  } catch (err) {
    if (!(err instanceof RetryableCreditError)) throw err;
    // The saga persisted retry_due with its own backoff: look again when it is due.
    const after = await deps.receipts.get(command.subject);
    return { status: "later", at: after?.nextAttemptAt ?? inMs(deps, RECHECK_MS) };
  }
}

/** Run one step for the command. Throws on an unexpected failure, which the worker retries. */
export async function handleCommand(command: Command, deps: CommandHandlerDeps = defaultCommandHandlerDeps): Promise<CommandOutcome> {
  return handleReceipt(command, deps);
}

/** Handler deps over the saga's own: its store, clock and engine. */
export function commandHandlerDeps(credit: CreditDeps): CommandHandlerDeps {
  return {
    now: credit.now,
    receipts: {
      get: (key) => credit.store.get(key),
      claim: (key, now, leaseUntil) => credit.store.claim(key, now, leaseUntil),
      advance: (receipt) => advanceReceipt(receipt, credit),
    },
  };
}

export const defaultCommandHandlerDeps: CommandHandlerDeps = commandHandlerDeps(defaultCreditDeps);
