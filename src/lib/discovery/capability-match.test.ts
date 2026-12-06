import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalizeCapability,
  capabilityMatchKeys,
  capabilityMatches,
} from "@/lib/discovery/capability-match";

test("capabilityMatchKeys emits pipe and colon forms", () => {
  const keys = capabilityMatchKeys([
    { pipeline: "text-to-image", modelId: "sdxl" },
    { pipeline: "live-runner", modelId: "*" },
  ]);
  assert.equal(keys.has("text-to-image|sdxl"), true);
  assert.equal(keys.has("text-to-image:sdxl"), true);
  assert.equal(keys.has("live-runner|*"), true);
  assert.equal(keys.has("live-runner:*"), true);
});

test("capabilityMatches matches exact, colon, and wildcard", () => {
  const keys = capabilityMatchKeys([
    { pipeline: "text-to-image", modelId: "sdxl" },
    { pipeline: "live-runner", modelId: "*" },
  ]);
  assert.equal(capabilityMatches("text-to-image|sdxl", keys), true);
  assert.equal(capabilityMatches("text-to-image:sdxl", keys), true);
  assert.equal(capabilityMatches("live-runner:anything", keys), true);
  assert.equal(capabilityMatches("batch:other", keys), false);
  assert.equal(capabilityMatches("  ", keys), false);
});

test("capabilityMatchKeys emits the canonical slash and bare-token forms", () => {
  const keys = capabilityMatchKeys([
    { pipeline: "livepeer-example", modelId: "hello-world" },
    // Bare wire token: splitCapability yields pipeline === model.
    { pipeline: "streamdiffusion-sdxl", modelId: "streamdiffusion-sdxl" },
    { pipeline: "live-runner", modelId: "*" },
  ]);
  assert.equal(keys.has("livepeer-example/hello-world"), true);
  assert.equal(keys.has("streamdiffusion-sdxl"), true);
  assert.equal(keys.has("live-runner/*"), true);
  // A bare key is only emitted when pipeline === modelId.
  assert.equal(keys.has("livepeer-example"), false);
  assert.equal(keys.has("live-runner"), false);
});

test("capabilityMatches accepts the canonical pipeline/model wire form", () => {
  const keys = capabilityMatchKeys([
    { pipeline: "livepeer-example", modelId: "hello-world" },
    { pipeline: "transcode", modelId: "ffmpeg" },
  ]);
  assert.equal(capabilityMatches("livepeer-example/hello-world", keys), true);
  assert.equal(capabilityMatches("transcode/ffmpeg", keys), true);
  assert.equal(capabilityMatches("  transcode/ffmpeg  ", keys), true);
  assert.equal(capabilityMatches("transcode/av1", keys), false);
  assert.equal(capabilityMatches("other/ffmpeg", keys), false);
});

test("capabilityMatches accepts bare-token capabilities", () => {
  const keys = capabilityMatchKeys([
    { pipeline: "streamdiffusion-sdxl", modelId: "streamdiffusion-sdxl" },
  ]);
  assert.equal(capabilityMatches("streamdiffusion-sdxl", keys), true);
  // Legacy spellings of the same entry still resolve.
  assert.equal(
    capabilityMatches("streamdiffusion-sdxl/streamdiffusion-sdxl", keys),
    true,
  );
  assert.equal(capabilityMatches("streamdiffusion-xl", keys), false);
});

test("capabilityMatches matches wildcard across every separator", () => {
  const keys = capabilityMatchKeys([{ pipeline: "live-runner", modelId: "*" }]);
  assert.equal(capabilityMatches("live-runner/anything", keys), true);
  assert.equal(capabilityMatches("live-runner|anything", keys), true);
  assert.equal(capabilityMatches("live-runner:anything", keys), true);
  assert.equal(capabilityMatches("live-runner", keys), true);
  assert.equal(capabilityMatches("live-runner/nested/model", keys), true);
  assert.equal(capabilityMatches("live-runner-x/anything", keys), false);
  assert.equal(capabilityMatches("other/anything", keys), false);
});

test("capabilityMatches does not mangle colons inside capability names", () => {
  const keys = capabilityMatchKeys([
    // Bare wire token containing a colon.
    {
      pipeline: "openai:images.generations",
      modelId: "openai:images.generations",
    },
    // Colons in both halves of a structured entry.
    { pipeline: "video:transcode", modelId: "h264:high" },
  ]);
  assert.equal(capabilityMatches("openai:images.generations", keys), true);
  assert.equal(capabilityMatches("video:transcode/h264:high", keys), true);
  assert.equal(capabilityMatches("video:transcode|h264:high", keys), true);
  // Regression: the old `.replace(":", "|")` split on the FIRST colon and failed.
  assert.equal(capabilityMatches("video:transcode:h264:high", keys), true);
  // No pipeline "openai" / "video" is ever derived without a wildcard row.
  assert.equal(capabilityMatches("openai:audio.speech", keys), false);
  assert.equal(capabilityMatches("openai", keys), false);
  assert.equal(capabilityMatches("video:transcode", keys), false);
});

test("canonicalizeCapability splits canonically and keeps legacy candidates", () => {
  assert.deepEqual(canonicalizeCapability("  transcode/ffmpeg  "), {
    raw: "transcode/ffmpeg",
    pipeline: "transcode",
    modelId: "ffmpeg",
    pipelineCandidates: ["transcode"],
  });
  assert.deepEqual(canonicalizeCapability("streamdiffusion-sdxl"), {
    raw: "streamdiffusion-sdxl",
    pipeline: "streamdiffusion-sdxl",
    modelId: "streamdiffusion-sdxl",
    pipelineCandidates: ["streamdiffusion-sdxl"],
  });
  assert.deepEqual(
    canonicalizeCapability("live-runner:anything")?.pipelineCandidates,
    ["live-runner:anything", "live-runner"],
  );
  assert.equal(canonicalizeCapability("   "), null);
  assert.equal(canonicalizeCapability(""), null);
});
