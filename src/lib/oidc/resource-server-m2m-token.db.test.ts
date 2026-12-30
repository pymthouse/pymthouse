/**
 * A real `client_credentials` token, minted by the provider from an M2M
 * client, presented to the resource server: the token carries the confidential
 * `m2m_…` client id, and the resource server answers with the app's public
 * `app_…` client id — what the users and keys guards compare with the path
 * (review finding on PR #707: cover an actual client-credentials token, not a
 * manually minted `app_…` claim).
 */
import assert from "node:assert/strict";

import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { NextRequest } from "next/server";

import { db } from "@/db/index";
import { oidcClients } from "@/db/schema";
import { ensureM2mBackendClient, rotateClientSecret } from "@/lib/oidc/clients";
import { getProvider, resetProvider } from "@/lib/oidc/provider";
import { verifyBearerCredential } from "@/lib/oidc/resource-server";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

import { POST } from "@/app/api/v1/oidc/[...oidc]/route";

const TOKEN_ENDPOINT = "http://localhost:3001/api/v1/oidc/token";

test("a client_credentials token is the credential of its app's public client", async (t) => {
  const app = await seedDeveloperAppWithClient({ name: "M2M resource server" });
  const m2m = await ensureM2mBackendClient({
    appInternalId: app.clientId,
    appDisplayName: "M2M resource server",
  });
  assert.ok(m2m, "the app got an M2M sibling");
  t.after(async () => {
    resetProvider();
    // The app row references the M2M client, so it goes first.
    await cleanupTestApp(app);
    await db.delete(oidcClients).where(eq(oidcClients.id, m2m.id));
  });

  const secret = await rotateClientSecret(m2m.clientId);
  assert.ok(secret, "the M2M client has a secret");

  // The provider caches clients from the database; rebuild it so it sees them.
  resetProvider();
  await getProvider();

  // Scope-less client_credentials requests are intercepted for the signer
  // mint (a pre-existing convention); ask for an allowed scope explicitly so
  // the provider itself answers, as it does for a Builder admin's token.
  const tokenResponse = await POST(
    new NextRequest(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from([m2m.clientId, secret].join(":")).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "users:token",
      }).toString(),
    }),
  );
  assert.equal(tokenResponse.status, 200, "the token endpoint answers");
  const { access_token } = (await tokenResponse.json()) as { access_token?: string };
  assert.ok(access_token, "the response carries an access token");

  // The token names the confidential client id; that is the shape the guards got wrong.
  const claims = decodeJwt(access_token);
  assert.equal(claims.client_id ?? claims.azp, m2m.clientId);

  const outcome = await verifyBearerCredential(access_token);
  assert.equal(outcome.status, "valid");
  if (outcome.status !== "valid") return;
  assert.equal(outcome.auth.appId, app.clientId, "the credential is the app's public client");
  assert.equal(outcome.auth.source, "oidc");
});