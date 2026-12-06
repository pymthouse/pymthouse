import assert from "node:assert/strict";
import test from "node:test";

import { planDisplayName } from "./network-default-plan-display";

test("planDisplayName maps internal network default name", () => {
  assert.equal(
    planDisplayName({ name: "__pymthouse_network_default__", isNetworkDefault: true }),
    "Network Discovery",
  );
  assert.equal(planDisplayName({ name: "Foo", isNetworkDefault: false }), "Foo");
});
