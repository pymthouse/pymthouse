/**
 * One message through the worker: whether it is due, what its handler answers, and what to publish before
 * its offset is committed. No Kafka here: the worker's consumer applies the step.
 */
import type { CommandOutcome } from "@/lib/events/handlers";
import { type Command, InvalidCommand, parseCommand } from "@/lib/events/command";
import {
  ATTEMPT_HEADER,
  deadLettered,
  delayed,
  DUE_AT_HEADER,
  MAX_ATTEMPTS,
  type Outgoing,
  retryDelayMs,
} from "@/lib/events/delivery";

export type IncomingMessage = {
  key: string | null;
  value: string | null;
  headers: Record<string, string | undefined>;
};

export type Step =
  /** Leave the message where it is, and its partition paused, until `at`. */
  | { kind: "not_due"; at: Date }
  /** Publish these, then commit the message. */
  | { kind: "ack"; publish: Outgoing[] };

export type ProcessDeps = {
  now: () => Date;
  handle: (command: Command) => Promise<CommandOutcome>;
  warn: (message: string, detail: Record<string, string | number>) => void;
};

function dueAt(message: IncomingMessage): Date | null {
  const raw = message.headers[DUE_AT_HEADER];
  if (!raw) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Failed attempts so far, from the header the worker set when it re-published the command. */
function failures(message: IncomingMessage): number {
  const parsed = Number.parseInt(message.headers[ATTEMPT_HEADER] ?? "0", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

export async function processMessage(message: IncomingMessage, deps: ProcessDeps): Promise<Step> {
  const now = deps.now();
  const due = dueAt(message);
  if (due && due > now) return { kind: "not_due", at: due };

  const value = message.value ?? "";
  const attempt = failures(message);
  let command: Command;
  try {
    command = parseCommand(value);
  } catch (err) {
    if (!(err instanceof InvalidCommand)) throw err;
    deps.warn("command dead-lettered: unreadable", { key: message.key ?? "", error: err.message });
    return { kind: "ack", publish: [deadLettered({ key: message.key ?? "", value, attempt, error: err.message })] };
  }

  try {
    const outcome = await deps.handle(command);
    if (outcome.status === "done") return { kind: "ack", publish: [] };
    return { kind: "ack", publish: [delayed({ key: command.key, value, at: outcome.at, now, attempt })] };
  } catch (err) {
    const failed = attempt + 1;
    const error = errorText(err);
    if (failed >= MAX_ATTEMPTS) {
      deps.warn("command dead-lettered: its handler kept failing", { key: command.key, type: command.type, attempt: failed, error });
      return { kind: "ack", publish: [deadLettered({ key: command.key, value, attempt: failed, error })] };
    }
    deps.warn("command failed; retrying", { key: command.key, type: command.type, attempt: failed, error });
    const at = new Date(now.getTime() + retryDelayMs(failed));
    return { kind: "ack", publish: [delayed({ key: command.key, value, at, now, attempt: failed })] };
  }
}
