import assert from "node:assert/strict";
import test from "node:test";

import { workerConfig, WorkerConfigError } from "@/worker/config";

test("brokers are required, and the group defaults to pymthouse-worker", () => {
  assert.throws(() => workerConfig({}), WorkerConfigError);
  const config = workerConfig({ PYMTHOUSE_KAFKA_BROKERS: " kafka:9092 , other:9092 ," });
  assert.deepEqual(config.kafka.brokers, ["kafka:9092", "other:9092"]);
  assert.equal(config.kafka.ssl, false);
  assert.equal(config.kafka.sasl, undefined);
  assert.equal(config.groupId, "pymthouse-worker");
});

test("SASL needs a known mechanism and both credentials", () => {
  const base = { PYMTHOUSE_KAFKA_BROKERS: "kafka:9092", PYMTHOUSE_KAFKA_TLS: "true" };
  const config = workerConfig({
    ...base,
    PYMTHOUSE_KAFKA_SASL_MECHANISM: "SCRAM-SHA-512",
    PYMTHOUSE_KAFKA_SASL_USERNAME: "worker",
    PYMTHOUSE_KAFKA_SASL_PASSWORD: "pw",
  });
  assert.equal(config.kafka.ssl, true);
  assert.deepEqual(config.kafka.sasl, { mechanism: "scram-sha-512", username: "worker", password: "pw" });
  assert.throws(() => workerConfig({ ...base, PYMTHOUSE_KAFKA_SASL_MECHANISM: "gssapi" }), /not supported/);
  assert.throws(() => workerConfig({ ...base, PYMTHOUSE_KAFKA_SASL_MECHANISM: "plain" }), /USERNAME/);
});
