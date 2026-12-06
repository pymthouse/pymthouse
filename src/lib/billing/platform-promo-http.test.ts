import assert from "node:assert/strict";
import test from "node:test";

import { platformGrantJson, platformGrantProblem } from "@/lib/billing/platform-promo-http";

test("the platform grant reads as decimal strings, with an unreadable grant as null", () => {
  const promo = { fundedUsdMicros: 9_000_000n, drawnUsdMicros: 5_000_000n, availableUsdMicros: 4_000_000n, pendingCount: 1 };
  const grant = {
    tenantId: "t1",
    status: "active",
    totalUsdMicros: 30_000_000n,
    unallocatedUsdMicros: 20_000_000n,
    spentUsdMicros: 1_000_000n,
    allocatedUnspentUsdMicros: 9_000_000n,
  };
  assert.deepEqual(platformGrantJson({ livemode: true, tenantId: "t1", grant, promo }), {
    livemode: true,
    tenantId: "t1",
    grant: {
      status: "active",
      totalUsdMicros: "30000000",
      unallocatedUsdMicros: "20000000",
      allocatedUnspentUsdMicros: "9000000",
      spentUsdMicros: "1000000",
    },
    promo: { fundedUsdMicros: "9000000", drawnUsdMicros: "5000000", availableUsdMicros: "4000000", pendingCount: 1 },
  });
  assert.equal(platformGrantJson({ livemode: false, tenantId: "t1", grant: null, promo }).grant, null);
  assert.equal(platformGrantProblem(new Error("other")), null);
});
