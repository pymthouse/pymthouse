/**
 * The worker's Kafka loop. Each message goes through {@link processMessage}; this file only applies the step:
 * a message not yet due pauses its partition until it is, and a handled one publishes what follows before its
 * offset is resolved. A crash between the two redelivers the message, and its handler repeats an idempotent
 * step.
 */
import type { Consumer, EachBatchPayload, IHeaders, KafkaMessage, Producer } from "kafkajs";

import { CONSUMED_TOPICS, type Outgoing } from "@/lib/events/delivery";
import { type IncomingMessage, processMessage, type ProcessDeps } from "@/lib/events/process";

function headerText(value: IHeaders[string]): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined ? undefined : first.toString();
}

function incoming(message: KafkaMessage): IncomingMessage {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(message.headers ?? {})) headers[name] = headerText(value);
  return { key: message.key?.toString() ?? null, value: message.value?.toString() ?? null, headers };
}

async function publish(producer: Producer, outgoing: readonly Outgoing[]): Promise<void> {
  if (outgoing.length === 0) return;
  await producer.sendBatch({
    topicMessages: outgoing.map(({ topic, key, value, headers }) => ({ topic, messages: [{ key, value, headers }] })),
  });
}

export type ConsumerLoop = {
  /** Clears the timers that would resume paused partitions. */
  stop: () => void;
};

export async function runCommandConsumer(consumer: Consumer, producer: Producer, deps: ProcessDeps): Promise<ConsumerLoop> {
  const resumes = new Set<NodeJS.Timeout>();

  async function eachBatch({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale, pause }: EachBatchPayload) {
    for (const message of batch.messages) {
      if (!isRunning() || isStale()) return;
      const step = await processMessage(incoming(message), deps);
      if (step.kind === "not_due") {
        // Unresolved, so it is fetched again when the partition resumes.
        const resume = pause();
        const timer = setTimeout(() => {
          resumes.delete(timer);
          resume();
        }, Math.max(0, step.at.getTime() - deps.now().getTime()));
        resumes.add(timer);
        return;
      }
      await publish(producer, step.publish);
      resolveOffset(message.offset);
      await commitOffsetsIfNecessary();
      await heartbeat();
    }
  }

  await consumer.subscribe({ topics: [...CONSUMED_TOPICS], fromBeginning: true });
  await consumer.run({ eachBatchAutoResolve: false, eachBatch });
  return {
    stop: () => {
      for (const timer of resumes) clearTimeout(timer);
      resumes.clear();
    },
  };
}
