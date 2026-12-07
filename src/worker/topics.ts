/**
 * The topics the worker owns: its delay topics and its DLQ. The command topic is the settlement service's,
 * created by its producer. Existing topics are left as they are: widening one would re-shard its keys.
 */
import type { Admin, ITopicConfig } from "kafkajs";

import { COMMAND_TOPIC, DELAY_TOPICS, DLQ_TOPIC } from "@/lib/events/delivery";

/** As the settlement service's topics, so one key keeps one lane across them. */
const PARTITIONS = 12;
const DAY_MS = 24 * 60 * 60_000;

function topic(name: string, retentionMs: number): ITopicConfig {
  return {
    topic: name,
    numPartitions: PARTITIONS,
    replicationFactor: 1,
    configEntries: [{ name: "retention.ms", value: String(retentionMs) }],
  };
}

export const WORKER_TOPICS: readonly ITopicConfig[] = [
  ...DELAY_TOPICS.map(({ topic: name }) => topic(name, 7 * DAY_MS)),
  topic(DLQ_TOPIC, 365 * DAY_MS),
];

/** Create the worker's topics that are missing, and check the command topic exists. */
export async function ensureWorkerTopics(admin: Admin): Promise<void> {
  const existing = new Set(await admin.listTopics());
  if (!existing.has(COMMAND_TOPIC)) {
    throw new Error(`${COMMAND_TOPIC} does not exist: start the settlement producer first, which creates it`);
  }
  const missing = WORKER_TOPICS.filter(({ topic: name }) => !existing.has(name));
  if (missing.length > 0) await admin.createTopics({ topics: [...missing], waitForLeaders: true });
}
