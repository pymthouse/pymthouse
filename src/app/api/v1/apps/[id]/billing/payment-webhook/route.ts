import { authorizeOwnerBillingM2m, readJsonObject } from "@/lib/billing/owner-billing-m2m-auth";
import { assertSafeJwksUri } from "@/lib/oidc/jwks-fetch";
import { subscribeToPaymentEvents, unsubscribeFromPaymentEvents } from "@/lib/payment-notifications/events";
import { parseWebhookUrl, signingRoot, subscriptionSecret } from "@/lib/payment-notifications/webhook";

type Context = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Context) {
  const { id } = await params;
  const access = await authorizeOwnerBillingM2m(request, id);
  if (!access) return Response.json({ error: "Not found" }, { status: 404 });
  const url = parseWebhookUrl((await readJsonObject(request)).url);
  if (!url || !await assertSafeJwksUri(url).catch(() => null)) {
    return Response.json({ error: "A publicly reachable HTTPS URL is required" }, { status: 400 });
  }
  const root = signingRoot();
  const sub = await subscribeToPaymentEvents(access.app.id, url);
  return Response.json({
    url: sub.url,
    signingSecret: subscriptionSecret(root, sub.appId, sub.signingNonce),
  }, { headers: { "cache-control": "no-store" } });
}

export async function DELETE(request: Request, { params }: Context) {
  const { id } = await params;
  const access = await authorizeOwnerBillingM2m(request, id);
  if (!access) return Response.json({ error: "Not found" }, { status: 404 });
  await unsubscribeFromPaymentEvents(access.app.id);
  return new Response(null, { status: 204 });
}
