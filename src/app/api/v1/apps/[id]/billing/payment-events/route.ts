import { authorizeOwnerBillingM2m } from "@/lib/billing/owner-billing-m2m-auth";
import { listPaymentEvents, parseEventPage } from "@/lib/payment-notifications/events";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await authorizeOwnerBillingM2m(request, id);
  if (!access) return Response.json({ error: "Not found" }, { status: 404 });
  const page = parseEventPage(new URL(request.url).searchParams);
  if (!page) return Response.json({ error: "Invalid cursor or limit" }, { status: 400 });
  return Response.json(await listPaymentEvents(access.app.id, page), {
    headers: { "cache-control": "private, no-store" },
  });
}
