import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OPENMETER_METER_DEFINITIONS } from "./entitlements";
import { JOB_EVENT_METERS, type JobEventMeter, toKonnectMeter } from "./job-event-meters";

const CONFIGS = ["docker/openmeter/config.yaml", "docker/openmeter/config.railway.yaml"];

/** A meter as the self-hosted config files write it under `meters:`. */
function asConfigYaml(meter: JobEventMeter): string {
  const lines = [
    `  - slug: ${meter.slug}`,
    `    description: ${meter.description}`,
    `    eventType: ${meter.eventType}`,
    `    aggregation: ${meter.aggregation}`,
    ...(meter.valueProperty ? [`    valueProperty: ${meter.valueProperty}`] : []),
    "    groupBy:",
    ...Object.entries(meter.groupBy).map(([name, path]) => `      ${name}: ${path}`),
  ];
  return lines.join("\n") + "\n";
}

test("each self-hosted OpenMeter config defines the job event meters as the code does", () => {
  for (const path of CONFIGS) {
    const config = readFileSync(path, "utf8");
    for (const meter of JOB_EVENT_METERS) {
      assert.ok(config.includes(asConfigYaml(meter)), `${path} lacks ${meter.slug} as defined in code`);
    }
  }
});

test("the self-hosted meter list carries the job event meters", () => {
  const slugs = OPENMETER_METER_DEFINITIONS.map((meter) => meter.slug);
  for (const meter of JOB_EVENT_METERS) {
    assert.ok(slugs.includes(meter.slug), meter.slug);
  }
});

test("a Konnect meter keeps the slug as its key and the group-by as its dimensions", () => {
  const wholesale = JOB_EVENT_METERS.find((meter) => meter.slug === "livepeer_job_wholesale_usd");
  assert.ok(wholesale);
  assert.deepEqual(toKonnectMeter(wholesale), {
    key: "livepeer_job_wholesale_usd",
    name: "Livepeer job wholesale (USD)",
    description: wholesale.description,
    event_type: "livepeer.job.cost",
    aggregation: "sum",
    value_property: "$.billable.fee_usd",
    dimensions: {
      client_id: "$.attributes.client_id",
      external_user_id: "$.attributes.external_user_id",
      app: "$.app",
      model: "$.model",
    },
  });
  const deliveries = JOB_EVENT_METERS.find((meter) => meter.aggregation === "COUNT");
  assert.ok(deliveries && !("value_property" in toKonnectMeter(deliveries)));
});

test("token meters sum a delivered job's measured input and output tokens", () => {
  const bySlug = new Map(JOB_EVENT_METERS.map((meter) => [meter.slug, meter]));
  for (const [slug, path] of [
    ["livepeer_job_input_tokens", "$.usage.input_tokens"],
    ["livepeer_job_output_tokens", "$.usage.output_tokens"],
  ] as const) {
    const meter = bySlug.get(slug);
    assert.ok(meter, slug);
    assert.equal(meter.eventType, "livepeer.job.delivered");
    assert.equal(meter.aggregation, "SUM");
    assert.equal(meter.valueProperty, path);
    assert.equal(meter.groupBy.external_user_id, "$.attributes.external_user_id");
  }
});
