/**
 * The worker's consumer against a real broker. Runs only with KAFKA_TEST_BROKERS set, for example a local
 * Redpanda: `docker run -p 19092:19092 redpandadata/redpanda redpanda start --mode dev-container
 * --kafka-addr 0.0.0.0:19092 --advertise-kafka-addr 127.0.0.1:19092`.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Kafka, logLevel } from "kafkajs";

import { receiptAdvance, type Command } from "@/lib/events/command";
import { COMMAND_TOPIC, DELAY_TOPICS, DUE_AT_HEADER } from "@/lib/events/delivery";
import type { CommandOutcome } from "@/lib/events/handlers";
import { runCommandConsumer } from "@/worker/consumer";
import { ensureWorkerTopics } from "@/worker/topics";

const brokers = process.env.KAFKA_TEST_BROKERS?.split(",").filter(Boolean) ?? [];
const DELAY_1M = DELAY_TOPICS[0].topic;

function waitFor(check: () => boolean, ms: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) resolve();
      else if (Date.now() - started > ms) reject(new Error(`not within ${ms}ms`));
      else setTimeout(tick, 50);
    };
    tick();
  });
}

async function delayTopicSize(kafka: Kafka): Promise<number> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const offsets = await admin.fetchTopicOffsets(DELAY_1M);
    return offsets.reduce((sum, { high }) => sum + Number(high), 0);
  } finally {
    await admin.disconnect();
  }
}

test("the consumer holds a message until it is due without blocking others, delays, and commits", { skip: brokers.length === 0 && "set KAFKA_TEST_BROKERS" }, async () => {
  const kafka = new Kafka({ clientId: "pymthouse-worker-test", brokers, logLevel: logLevel.NOTHING });
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic: COMMAND_TOPIC, numPartitions: 12 }], waitForLeaders: true });
  await ensureWorkerTopics(admin);
  await admin.disconnect();

  const run = randomUUID();
  const ours = (command: Command) => command.subject.paymentIntentId.startsWith(`pi_${run}`);
  const now = () => new Date();
  const dueLater = receiptAdvance({ livemode: false, stripeAccountId: "platform", paymentIntentId: `pi_${run}_due` });
  const waits = receiptAdvance({ livemode: false, stripeAccountId: "platform", paymentIntentId: `pi_${run}_waits` });
  const handled = new Map<string, number>();
  const handle = async (command: Command): Promise<CommandOutcome> => {
    if (!ours(command)) return { status: "done" };
    handled.set(command.subject.paymentIntentId, Date.now());
    return command.id === waits.id ? { status: "later", at: new Date(Date.now() + 30_000) } : { status: "done" };
  };

  const producer = kafka.producer();
  await producer.connect();
  const delaySizeBefore = await delayTopicSize(kafka);
  const started = Date.now();
  const due = new Date(started + 3_000);
  // Same delay-topic partition first: a message due in 3s, then the one from the command topic.
  await producer.send({
    topic: DELAY_1M,
    messages: [{ key: dueLater.key, value: JSON.stringify(dueLater), headers: { [DUE_AT_HEADER]: due.toISOString() } }],
  });
  await producer.send({ topic: COMMAND_TOPIC, messages: [{ key: waits.key, value: JSON.stringify(waits) }] });

  const groupId = `pymthouse-worker-test-${run}`;
  const consumer = kafka.consumer({ groupId });
  await consumer.connect();
  const loop = await runCommandConsumer(consumer, producer, { now, handle, warn: () => {} });
  try {
    await waitFor(() => handled.has(waits.subject.paymentIntentId), 20_000);
    assert.ok(!handled.has(dueLater.subject.paymentIntentId), "the delayed message is not handled before it is due");
    await waitFor(() => handled.has(dueLater.subject.paymentIntentId), 20_000);
    assert.ok(handled.get(dueLater.subject.paymentIntentId)! >= due.getTime(), "handled once due");
    // The command that must wait went to the one-minute delay topic.
    await waitFor(() => false, 500).catch(() => {});
    assert.equal(await delayTopicSize(kafka), delaySizeBefore + 2);
  } finally {
    loop.stop();
    await consumer.disconnect();
  }

  // Offsets were committed: the same group handles neither message again.
  handled.clear();
  const again = kafka.consumer({ groupId });
  await again.connect();
  const loop2 = await runCommandConsumer(again, producer, { now, handle, warn: () => {} });
  try {
    await waitFor(() => false, 4_000).catch(() => {});
    assert.equal(handled.size, 0);
  } finally {
    loop2.stop();
    await again.disconnect();
    await producer.disconnect();
  }
});
