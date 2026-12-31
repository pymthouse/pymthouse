import test from "node:test";
import assert from "node:assert/strict";

const skipDb = !(
  process.env.DATABASE_URL && process.env.PYMTHOUSE_TEST_DATABASE_URL_UNSET !== "1"
);

test(
  "authenticateRequestOutcome accepts pmth bearer tokens",
  { skip: skipDb },
  async () => {
    const { createSession, authenticateRequestOutcome } = await import("./auth");
    const { token } = await createSession({
      scopes: "sign:job",
      expiresInDays: 1,
    });

    const request = {
      headers: new Headers({
        authorization: `Bearer ${token}`,
      }),
    } as any;

    const outcome = await authenticateRequestOutcome(request);
    assert.equal(outcome?.status, "valid");
    if (outcome?.status !== "valid") return;
    assert.equal(outcome.auth.scopes, "sign:job");
    assert.equal(outcome.auth.source, "session");
  },
);
