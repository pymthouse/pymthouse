/**
 * How the worker carries a command on (docs/adr-money-events.md, "The PymtHouse worker"): which topic a
 * command waits in, when it is due, and when a failing one gives up. Pure: no Kafka, no clock.
 *
 * Each delay topic holds one fixed delay, so its messages are appended in due order and a consumer that finds
 * a partition's head not yet due pauses that partition until it is. A command that must wait longer than the
 * longest delay hops again when it arrives: its handler re-reads the state, so arriving early does no harm.
 */
export const COMMAND_TOPIC = "pymthouse.commands.v1";
export const DLQ_TOPIC = "pymthouse.commands.dlq.v1";

export type DelayTopic = { topic: string; delayMs: number };

/** Shortest first. */
export const DELAY_TOPICS: readonly DelayTopic[] = [
  { topic: "pymthouse.commands.delay.1m.v1", delayMs: 60_000 },
  { topic: "pymthouse.commands.delay.15m.v1", delayMs: 15 * 60_000 },
  { topic: "pymthouse.commands.delay.1h.v1", delayMs: 60 * 60_000 },
];

/** Every topic the worker consumes. */
export const CONSUMED_TOPICS: readonly string[] = [COMMAND_TOPIC, ...DELAY_TOPICS.map(({ topic }) => topic)];

/** Headers the worker sets on a command it re-publishes. */
export const DUE_AT_HEADER = "pymthouse-due-at";
export const ATTEMPT_HEADER = "pymthouse-attempt";
export const ERROR_HEADER = "pymthouse-error";

/** Waits before retrying a handler that threw, by failures so far; past the last, the command is dead-lettered. */
const RETRY_WAITS_MS: readonly number[] = [60_000, 60_000, 60_000, 15 * 60_000, 15 * 60_000, 60 * 60_000, 60 * 60_000];

/** A command whose handler keeps throwing goes to the DLQ on this failure (about two and a half hours in). */
export const MAX_ATTEMPTS = RETRY_WAITS_MS.length + 1;

/** The wait before the next attempt after `failures` failures (1-based). Each is one delay topic's delay. */
export function retryDelayMs(failures: number): number {
  return RETRY_WAITS_MS[Math.min(Math.max(failures, 1), RETRY_WAITS_MS.length) - 1];
}

/**
 * The delay topic for a wait: the longest delay that does not overshoot it, or the shortest when the wait is
 * shorter than every delay.
 */
export function delayTopicFor(waitMs: number): DelayTopic {
  let chosen = DELAY_TOPICS[0];
  for (const candidate of DELAY_TOPICS) {
    if (candidate.delayMs <= waitMs) chosen = candidate;
  }
  return chosen;
}

/** A command to publish, as the worker hands it to Kafka. */
export type Outgoing = {
  topic: string;
  key: string;
  value: string;
  headers: Record<string, string>;
};

/** Delay `value` until about `at` (never sooner than the topic's delay), keeping its attempt count. */
export function delayed(input: { key: string; value: string; at: Date; now: Date; attempt: number }): Outgoing {
  const { topic, delayMs } = delayTopicFor(input.at.getTime() - input.now.getTime());
  return {
    topic,
    key: input.key,
    value: input.value,
    headers: {
      [DUE_AT_HEADER]: new Date(input.now.getTime() + delayMs).toISOString(),
      [ATTEMPT_HEADER]: String(input.attempt),
    },
  };
}

/** Send `value` to the DLQ with the reason. */
export function deadLettered(input: { key: string; value: string; attempt: number; error: string }): Outgoing {
  return {
    topic: DLQ_TOPIC,
    key: input.key,
    value: input.value,
    headers: { [ATTEMPT_HEADER]: String(input.attempt), [ERROR_HEADER]: input.error.slice(0, 1_000) },
  };
}
