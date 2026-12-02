import assert from "node:assert/strict";

import { resetBillingIdentityCache } from "@/lib/openmeter/billing-identity";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";
import { withTemporaryPlatformDefault } from "@/test-utils/platform-default-lock";

import { MintUserSignerTokenError, mintSignerJwtForExternalUser } from "./mint-user-signer-token";

test("minting for an id on the platform default that is no platform user is a 400, not a server error", async (t) => {
  const seeded = await seedDeveloperAppWithClient();
  t.after(async () => cleanupTestApp(seeded));

  await withTemporaryPlatformDefault(seeded.clientId, async () => {
    resetBillingIdentityCache();
    await assert.rejects(
      mintSignerJwtForExternalUser({
        publicClientId: seeded.clientId,
        developerAppId: seeded.clientId,
        externalUserId: "m2m-created-user-7",
      }),
      (err: unknown) =>
        err instanceof MintUserSignerTokenError && err.status === 400 && err.code === "invalid_request",
    );
  });
});
