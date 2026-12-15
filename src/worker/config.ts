/**
 * The worker's Kafka settings, from the environment. They name the same broker as the settlement service's
 * `SETTLEMENT_KAFKA_*` variables, so the worker reads the commands the settlement producer publishes.
 */
import type { KafkaConfig, SASLOptions } from "kafkajs";

export type WorkerConfig = {
  kafka: KafkaConfig;
  groupId: string;
};

export class WorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerConfigError";
  }
}

const SASL_MECHANISMS = new Set(["plain", "scram-sha-256", "scram-sha-512"]);

function sasl(env: Record<string, string | undefined>): SASLOptions | undefined {
  const mechanism = env.PYMTHOUSE_KAFKA_SASL_MECHANISM?.trim().toLowerCase();
  if (!mechanism) return undefined;
  if (!SASL_MECHANISMS.has(mechanism)) {
    throw new WorkerConfigError(`PYMTHOUSE_KAFKA_SASL_MECHANISM ${JSON.stringify(mechanism)} is not supported`);
  }
  const username = env.PYMTHOUSE_KAFKA_SASL_USERNAME?.trim();
  const password = env.PYMTHOUSE_KAFKA_SASL_PASSWORD;
  if (!username || !password) {
    throw new WorkerConfigError("PYMTHOUSE_KAFKA_SASL_USERNAME and PYMTHOUSE_KAFKA_SASL_PASSWORD are required with a SASL mechanism");
  }
  return { mechanism, username, password } as SASLOptions;
}

export function workerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const brokers = (env.PYMTHOUSE_KAFKA_BROKERS ?? "")
    .split(",")
    .map((broker) => broker.trim())
    .filter(Boolean);
  if (brokers.length === 0) throw new WorkerConfigError("PYMTHOUSE_KAFKA_BROKERS is required");
  return {
    kafka: {
      clientId: "pymthouse-worker",
      brokers,
      ssl: env.PYMTHOUSE_KAFKA_TLS === "true",
      sasl: sasl(env),
    },
    groupId: env.PYMTHOUSE_KAFKA_GROUP_ID?.trim() || "pymthouse-worker",
  };
}
