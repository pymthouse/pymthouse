/**
 * The PymtHouse worker (docs/adr-money-events.md): consumes the commands that carry PymtHouse's money flows
 * on, from the settlement service's Kafka. Run with `npm run worker`.
 */
import { Kafka, logLevel, Partitioners } from "kafkajs";

import { closeDb } from "@/db/index";
import { handleCommand } from "@/lib/events/handlers";
import { sanitizeForLog } from "@/lib/sanitize-for-log";
import { runCommandConsumer } from "@/worker/consumer";
import { workerConfig } from "@/worker/config";
import { ensureWorkerTopics } from "@/worker/topics";

const TAG = "[pymthouse-worker]";

async function main(): Promise<void> {
  const config = workerConfig();
  const kafka = new Kafka({ ...config.kafka, logLevel: logLevel.WARN });
  const admin = kafka.admin();
  await admin.connect();
  try {
    await ensureWorkerTopics(admin);
  } finally {
    await admin.disconnect();
  }

  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, createPartitioner: Partitioners.DefaultPartitioner });
  const consumer = kafka.consumer({ groupId: config.groupId });
  await Promise.all([producer.connect(), consumer.connect()]);
  const loop = await runCommandConsumer(consumer, producer, {
    now: () => new Date(),
    handle: handleCommand,
    warn: (message, detail) => {
      const fields = Object.entries(detail).map(([name, value]) => `${name}=${sanitizeForLog(String(value))}`);
      console.warn(TAG, message, ...fields);
    },
  });
  console.info(TAG, "consuming as", config.groupId);

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(TAG, signal, "received; stopping");
    loop.stop();
    await consumer.disconnect();
    await producer.disconnect();
    await closeDb();
  };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
  consumer.on(consumer.events.CRASH, ({ payload }) => {
    if (!payload.restart) {
      console.error(TAG, "consumer crashed and will not restart:", sanitizeForLog(payload.error.message));
      process.exitCode = 1;
      void stop("CRASH");
    }
  });
}

main().catch((err) => {
  console.error(TAG, "failed to start:", sanitizeForLog(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
  void closeDb();
});
