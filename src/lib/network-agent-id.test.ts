import assert from "node:assert/strict";
import test from "node:test";

import { isNetworkAgentExternalUserId, networkAgentExternalUserId } from "@/lib/network-agent-id";

const FINGERPRINT = "0123456789abcdef0123456789abcdef";

test("agent ids are recognised bare and in the owner: wire form", () => {
  const id = networkAgentExternalUserId(FINGERPRINT);
  assert.equal(id, `agent:${FINGERPRINT}`);
  assert.equal(isNetworkAgentExternalUserId(id), true);
  assert.equal(isNetworkAgentExternalUserId(` owner:${id} `), true);
});

test("account and integrator ids are not agents", () => {
  for (const id of ["", "agent:", "agent:smith", `x-agent:${FINGERPRINT}`, `agent:${FINGERPRINT}0`, FINGERPRINT, "eu_agent"]) {
    assert.equal(isNetworkAgentExternalUserId(id), false, id);
  }
});
