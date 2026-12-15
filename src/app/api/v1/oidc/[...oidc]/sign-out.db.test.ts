/**
 * Signing out, end to end against Postgres: a browser that is signed in to PymtHouse and to an
 * app through it. Whichever of the two the person signs out of, the next sign-in has to ask.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";

import { db } from "@/db/index";
import { oidcClients } from "@/db/schema";
import { saveOidcConsentGrant } from "@/lib/oidc/consent-grant";
import { getIssuer } from "@/lib/oidc/issuer-urls";
import { getProvider, resetProvider } from "@/lib/oidc/provider";
import { test } from "@/test-utils/db-guard";
import { cleanupTestApp, createTestUserWithCleanup, seedDeveloperAppWithClient } from "@/test-utils/fixtures";

import { GET, POST } from "./route";

const CALLBACK = "https://app.example.test/auth/callback";
/** On its own origin, which no redirect URI of the app is on. */
const SIGNED_OUT = "https://www.example.test/signed-out";
const DASHBOARD_COOKIE = "next-auth.session-token";
/** The dashboard's cookie over HTTPS, as in production. */
const SECURE_DASHBOARD_COOKIE = `__Secure-${DASHBOARD_COOKIE}`;
const SCOPE = "openid profile email";

/** A browser's cookies for PymtHouse, sent with each request and updated from each answer. */
class Browser {
  readonly cookies = new Map<string, string>();

  constructor(readonly dashboardCookie = DASHBOARD_COOKIE) {}

  async get(url: string): Promise<Response> {
    return this.keep(await GET(new NextRequest(url, { headers: this.headers() })));
  }

  async submit(url: string, form: Record<string, string>): Promise<Response> {
    const headers = { ...this.headers(), "content-type": "application/x-www-form-urlencoded" };
    const body = new URLSearchParams(form).toString();
    return this.keep(await POST(new NextRequest(url, { method: "POST", headers, body })));
  }

  async signInToDashboard(userId: string): Promise<void> {
    this.cookies.set(this.dashboardCookie, await encode({ token: { userId }, secret: process.env.NEXTAUTH_SECRET! }));
  }

  private headers() {
    return { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
  }

  private keep(answer: Response): Response {
    for (const line of answer.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      // Browsers ignore these, so a cookie "removed" this way would stay.
      if (name.startsWith("__Secure-") && !/; secure/i.test(line)) continue;
      if (value && !/expires=Thu, 01 Jan 1970/i.test(line)) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
    return answer;
  }
}

/** An app people sign in to through PymtHouse, and a browser signed in to both as `userId`. */
async function signedInBrowser(t: TestContext, browser = new Browser()) {
  const app = await seedDeveloperAppWithClient();
  const { clientId, userId } = app;
  await db
    .update(oidcClients)
    .set({
      redirectUris: JSON.stringify([CALLBACK]),
      postLogoutRedirectUris: JSON.stringify([SIGNED_OUT]),
      grantTypes: "authorization_code,refresh_token",
      allowedScopes: SCOPE,
    })
    .where(eq(oidcClients.clientId, clientId));
  resetProvider();
  t.after(async () => {
    resetProvider();
    await cleanupTestApp(app);
  });

  await browser.signInToDashboard(userId);
  // The provider hands any browser a session; signing in and consenting is what fills it.
  await browser.get(`${getIssuer()}/session/end`);
  const provider = await getProvider();
  const session = (await provider.Session.find(browser.cookies.get("_session")!))!;
  session.loginAccount({ accountId: userId });
  session.grantIdFor(clientId, (await saveOidcConsentGrant({ provider, clientId, accountId: userId, scope: SCOPE }))!);
  await session.save(3600);
  return { browser, clientId, userId };
}

/** Where the app's sign-in link leads: back to the app with a code, or to a PymtHouse page that asks. */
async function startSignIn(browser: Browser, clientId: string, extra: Record<string, string> = {}): Promise<URL> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: SCOPE,
    state: "s",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    ...extra,
  });
  const answer = await browser.get(`${getIssuer()}/auth?${query}`);
  assert.equal(answer.status, 303);
  return new URL(answer.headers.get("location")!);
}

async function askedTo(location: URL): Promise<string> {
  assert.equal(location.pathname, "/oidc/interaction");
  const interaction = await (await getProvider()).Interaction.find(location.searchParams.get("uid")!);
  return interaction!.prompt.name;
}

/** Signs in as `accountId` on the page the sign-in led to, as the interaction page does, and goes on. */
async function finishSignIn(browser: Browser, page: URL, clientId: string, accountId: string): Promise<Response> {
  const provider = await getProvider();
  const interaction = (await provider.Interaction.find(page.searchParams.get("uid")!))!;
  const grantId = await saveOidcConsentGrant({ provider, clientId, accountId, scope: SCOPE });
  interaction.result = { login: { accountId, remember: true }, consent: { grantId } };
  await interaction.save(600);
  return browser.get(interaction.returnTo);
}

async function openedAs(answer: Response): Promise<string | undefined> {
  const location = new URL(answer.headers.get("location")!);
  assert.equal(location.origin + location.pathname, CALLBACK);
  const code = await (await getProvider()).AuthorizationCode.find(location.searchParams.get("code")!);
  return code?.accountId;
}

function confirmationToken(page: string): string {
  return /name="xsrf" value="([^"]+)"/.exec(page)![1];
}

/** The app's sign-out link, then the person's answer on PymtHouse's confirmation page. */
async function signOutFromApp(browser: Browser, clientId: string, answer: { logout?: "yes" } = { logout: "yes" }) {
  const query = new URLSearchParams({ client_id: clientId, post_logout_redirect_uri: SIGNED_OUT, state: "bye" });
  const page = await browser.get(`${getIssuer()}/session/end?${query}`);
  assert.equal(page.status, 200);
  return browser.submit(`${getIssuer()}/session/end/confirm`, { xsrf: confirmationToken(await page.text()), ...answer });
}

test("someone signed in to PymtHouse goes straight through to the app", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  const location = await startSignIn(browser, clientId);
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.ok(location.searchParams.get("code"));
});

test("signing out of the PymtHouse dashboard makes the app's next sign-in ask", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  browser.cookies.delete(DASHBOARD_COOKIE);
  assert.equal(await askedTo(await startSignIn(browser, clientId)), "login");
});

test("an app that asks without showing a page is told the person has to sign in", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  browser.cookies.delete(DASHBOARD_COOKIE);
  const location = await startSignIn(browser, clientId, { prompt: "none" });
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get("error"), "login_required");
});

test("signing in to PymtHouse as someone else never opens the app as the person before", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  await browser.signInToDashboard(await createTestUserWithCleanup(t));
  assert.equal(await askedTo(await startSignIn(browser, clientId)), "login");
});

test("signing back in after signing out opens the app again", async (t) => {
  const { browser, clientId, userId } = await signedInBrowser(t);
  await signOutFromApp(browser, clientId);
  const page = await startSignIn(browser, clientId);
  await browser.signInToDashboard(userId);
  assert.equal(await openedAs(await finishSignIn(browser, page, clientId, userId)), userId);
});

test("the new person's sign-in finishes as them and keeps their PymtHouse sign-in", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  const newPerson = await createTestUserWithCleanup(t);
  await browser.signInToDashboard(newPerson);
  const page = await startSignIn(browser, clientId);
  // The provider first ends the session of the person before, through a form the browser submits itself.
  const swap = await finishSignIn(browser, page, clientId, newPerson);
  const resume = await browser.submit(`${getIssuer()}/session/end/confirm`, {
    xsrf: confirmationToken(await swap.text()),
    logout: "yes",
  });
  assert.equal(await openedAs(await browser.get(resume.headers.get("location")!)), newPerson);
  assert.ok(browser.cookies.has(DASHBOARD_COOKIE));
});

test("signing out from the app ends the PymtHouse sign-in too, and returns to the app", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  const answer = await signOutFromApp(browser, clientId);
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get("location"), `${SIGNED_OUT}?state=bye`);
  assert.ok(!browser.cookies.has(DASHBOARD_COOKIE), "signed out of the dashboard");
  assert.equal(await askedTo(await startSignIn(browser, clientId)), "login");
});

test("signing out works the same over HTTPS, where the dashboard's cookie has another name", async (t) => {
  const before = process.env.NEXTAUTH_URL;
  process.env.NEXTAUTH_URL = "https://pymthouse.example.test";
  t.after(() => {
    if (before === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = before;
    resetProvider();
  });
  const { browser, clientId } = await signedInBrowser(t, new Browser(SECURE_DASHBOARD_COOKIE));
  const signedIn = await startSignIn(browser, clientId);
  assert.equal(signedIn.origin + signedIn.pathname, CALLBACK);
  await signOutFromApp(browser, clientId);
  assert.ok(!browser.cookies.has(SECURE_DASHBOARD_COOKIE), "signed out of the dashboard");
  assert.equal(await askedTo(await startSignIn(browser, clientId)), "login");
});

test("a dashboard session split over several cookies is cleared whole", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  const value = browser.cookies.get(DASHBOARD_COOKIE)!;
  browser.cookies.delete(DASHBOARD_COOKIE);
  browser.cookies.set(`${DASHBOARD_COOKIE}.0`, value.slice(0, 40));
  browser.cookies.set(`${DASHBOARD_COOKIE}.1`, value.slice(40));
  await signOutFromApp(browser, clientId);
  assert.deepEqual([...browser.cookies.keys()].filter((name) => name.startsWith(DASHBOARD_COOKIE)), []);
});

test("choosing to stay signed in keeps the PymtHouse sign-in", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  assert.equal((await signOutFromApp(browser, clientId, {})).status, 303);
  assert.ok(browser.cookies.has(DASHBOARD_COOKIE));
});

test("signing out one person leaves someone else's PymtHouse sign-in alone", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  await browser.signInToDashboard(await createTestUserWithCleanup(t));
  assert.equal((await signOutFromApp(browser, clientId)).status, 303);
  assert.ok(browser.cookies.has(DASHBOARD_COOKIE));
});

test("with no app sign-in to end, nothing asks the person, so their PymtHouse sign-in stays", async (t) => {
  const { browser, clientId } = await signedInBrowser(t);
  browser.cookies.delete("_session");
  await signOutFromApp(browser, clientId);
  assert.ok(browser.cookies.has(DASHBOARD_COOKIE));
});

test("a forged confirmation signs nobody out", async (t) => {
  const { browser } = await signedInBrowser(t);
  const answer = await browser.submit(`${getIssuer()}/session/end/confirm`, { xsrf: randomUUID(), logout: "yes" });
  assert.equal(answer.status, 400);
  assert.ok(browser.cookies.has(DASHBOARD_COOKIE));
});
