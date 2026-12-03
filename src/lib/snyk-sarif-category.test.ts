import assert from "node:assert/strict";
import test from "node:test";

import {
  stabilizeSnykSarifLog,
  stableSnykAutomationId,
} from "@/lib/snyk-sarif-category";

test("drops the per-run timestamp so the category stays put", () => {
  assert.equal(
    stableSnykAutomationId(
      "Snyk/Open Source/pymthouse/2026-10-07T16:32:29Z",
    ),
    "Snyk/Open Source/pymthouse/",
  );
  assert.equal(
    stableSnykAutomationId("Snyk/Code/2026-12-03T05:59:42Z"),
    "Snyk/Code/",
  );
});

test("drops the project index newer Snyk CLIs insert before the timestamp", () => {
  assert.equal(
    stableSnykAutomationId(
      "Snyk/Open Source/pymthouse/0/2026-12-03T05:59:55.085Z",
    ),
    "Snyk/Open Source/pymthouse/",
  );
  assert.equal(
    stableSnykAutomationId(
      "Snyk/Open Source/github.com/pymthouse/signer-turnkey-bootstrap/1/2026-12-03T05:59:55.085Z",
    ),
    "Snyk/Open Source/github.com/pymthouse/signer-turnkey-bootstrap/",
  );
  assert.equal(
    stableSnykAutomationId(
      "Snyk/Open Source/github.com/pymthouse/signer-turnkey-bootstrap/2026-10-07T16:32:29Z",
    ),
    "Snyk/Open Source/github.com/pymthouse/signer-turnkey-bootstrap/",
  );
});

test("leaves an id that is already a stable category unchanged", () => {
  assert.equal(
    stableSnykAutomationId("Snyk/Open Source/pymthouse/"),
    "Snyk/Open Source/pymthouse/",
  );
  assert.equal(
    stableSnykAutomationId("Snyk/Open Source/pymthouse"),
    "Snyk/Open Source/pymthouse",
  );
  assert.equal(
    stableSnykAutomationId("Snyk/Open Source/pymthouse/0"),
    "Snyk/Open Source/pymthouse/0",
  );
});

test("rewrites every run and leaves runs without an id alone", () => {
  const log = stabilizeSnykSarifLog({
    runs: [
      {
        automationDetails: {
          id: "Snyk/Open Source/pymthouse/0/2026-12-03T05:59:55.085Z",
        },
      },
      {},
      {
        automationDetails: {
          id: "Snyk/Code/2026-12-03T05:59:42Z",
        },
      },
    ],
  });

  assert.deepEqual(
    log.runs?.map((run) => run.automationDetails?.id),
    ["Snyk/Open Source/pymthouse/", undefined, "Snyk/Code/"],
  );
});
