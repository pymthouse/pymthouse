import { and, eq, isNull } from "drizzle-orm";

import { db } from "@/db";
import {
  clearinghousePaymentRoutes as routes,
  clearinghousePrepaidReceipts as receipts,
  developerApps,
  oidcClients,
} from "@/db/schema";

export type PaymentRoute = typeof routes.$inferSelect;
export type PrepaidPayment = Omit<PaymentRoute, "appId"> & {
  sourcePaymentId: string;
  amountUsdMicros: bigint;
};
type Receipt = typeof receipts.$inferSelect;
type Recipient = Pick<PaymentRoute, "clientId" | "endUserId" | "livemode">;

export class InvalidPayment extends Error {}

export function m4PaymentsEnabled(): boolean {
  return process.env.PYMTHOUSE_PAYMENT_BRIDGE === "m4";
}

async function findRoute(recipient: Recipient): Promise<PaymentRoute> {
  // Bind the public client in Stripe metadata to the registered developer app.
  const [match] = await db.select({ route: routes }).from(routes)
    .innerJoin(developerApps, eq(routes.appId, developerApps.id))
    .innerJoin(oidcClients, eq(developerApps.oidcClientId, oidcClients.id))
    .where(and(eq(oidcClients.clientId, recipient.clientId), eq(routes.clientId, recipient.clientId),
      eq(routes.endUserId, recipient.endUserId), eq(routes.livemode, recipient.livemode)));
  if (!match) throw new InvalidPayment("No clearinghouse payment route for this user and plane");
  return match.route;
}

/** Pin the authority at payment creation so toggling the flag cannot fund two wallets. */
export async function prepaidMetadata(recipient: Recipient): Promise<Record<string, string>> {
  if (!m4PaymentsEnabled()) return { pymthouse_credit_authority: "openmeter" };
  const route = await findRoute(recipient);
  return {
    pymthouse_credit_authority: "m4",
    m4_end_user_id: route.endUserId,
    m4_grant_id: route.grantId,
    m4_actor_id: route.actorId,
    m4_allocation_id: route.allocationId,
  };
}

function sameRoute(a: Omit<PaymentRoute, "appId">, b: Omit<PaymentRoute, "appId">): boolean {
  return a.clientId === b.clientId && a.endUserId === b.endUserId && a.livemode === b.livemode &&
    a.grantId === b.grantId && a.actorId === b.actorId && a.allocationId === b.allocationId;
}

async function beginPayment(payment: PrepaidPayment): Promise<Receipt> {
  const byPayment = eq(receipts.sourcePaymentId, payment.sourcePaymentId);
  let [receipt] = await db.select().from(receipts).where(byPayment);
  if (!receipt) {
    const route = await findRoute(payment);
    if (!sameRoute(payment, route)) throw new InvalidPayment("Payment metadata conflicts with its registered route");
    await db.insert(receipts).values({ ...payment, appId: route.appId, currency: "USD" }).onConflictDoNothing();
    [receipt] = await db.select().from(receipts).where(byPayment);
  }
  if (!receipt || !sameRoute(payment, receipt) || receipt.amountUsdMicros !== payment.amountUsdMicros) {
    throw new InvalidPayment("PaymentIntent already registered with different funding details");
  }
  return receipt;
}

async function markGrant(id: string): Promise<void> {
  await db.update(receipts).set({ grantCreditedAt: new Date() })
    .where(and(eq(receipts.sourcePaymentId, id), isNull(receipts.grantCreditedAt)));
}

async function markCredited(id: string): Promise<void> {
  await db.update(receipts).set({ creditedAt: new Date() })
    .where(and(eq(receipts.sourcePaymentId, id), isNull(receipts.creditedAt)));
}

function segment(id: string): string {
  if (!id || id.length > 200 || id.trim() !== id || id === "." || id === ".." ||
      /[/\\?#%\p{Cc}]/u.test(id)) {
    throw new InvalidPayment("Invalid clearinghouse path identifier");
  }
  return encodeURIComponent(id);
}

function origin(name: string): string {
  const url = new URL(process.env[name] || "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid clearinghouse origin");
  return url.origin;
}

function tenantToken(grantId: string): string {
  const values: unknown = JSON.parse(process.env.M4_TENANT_TOKENS || "{}");
  if (!values || typeof values !== "object" || !Object.hasOwn(values, grantId)) {
    throw new Error("Missing clearinghouse tenant credential");
  }
  const token = (values as Record<string, unknown>)[grantId];
  if (typeof token !== "string" || !token.trim()) throw new Error("Invalid clearinghouse tenant credential");
  return token;
}

async function call(url: string, token: string, body?: object): Promise<Response> {
  if (!token) throw new Error("Missing clearinghouse credential");
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Clearinghouse returned HTTP " + response.status);
  return response;
}

const tenantActorPath = "/v1/clearinghouse/actors/{actor_id}/allocation";
function matchesAllocation(value: Record<string, unknown>, p: PrepaidPayment): boolean {
  return value.tenant_id === p.grantId && value.grant_id === p.grantId && value.actor_id === p.actorId &&
    value.allocation_id === p.allocationId && value.currency === "USD";
}

function topUpBody(payment: PrepaidPayment) {
  const micros = payment.amountUsdMicros;
  const decimal = String(micros / 1_000_000n) + "." + String(micros % 1_000_000n).padStart(6, "0");
  return { amount: { amount: decimal, currency: "USD" }, operation_ref: payment.sourcePaymentId };
}

async function verifyAllocation(payment: PrepaidPayment): Promise<void> {
  const base = origin("M4_PUBLIC_URL");
  const token = tenantToken(payment.grantId);
  const spec = await (await call(base + "/openapi.json", token)).json();
  const ref = spec.paths?.[tenantActorPath + "/top-up"]?.post?.requestBody?.content?.["application/json"]?.schema?.$ref;
  const schema = typeof ref === "string" && ref.startsWith("#/components/schemas/")
    ? spec.components?.schemas?.[ref.slice("#/components/schemas/".length)] : undefined;
  if (!schema?.properties?.expected_allocation_id) {
    throw new Error("Clearinghouse must support conditional allocation top-up before accepting a prepaid payment");
  }
  const path = tenantActorPath.replace("{actor_id}", segment(payment.actorId));
  const actor = await (await call(base + path, token)).json();
  if (!matchesAllocation(actor, payment) || actor.status === "revoked") {
    throw new InvalidPayment("The paid allocation has changed");
  }
}

async function fundGrant(payment: PrepaidPayment): Promise<void> {
  const path = "/v1/clearinghouse/tenants/" + segment(payment.grantId) + "/grant/top-up";
  await call(origin("M4_PRIVATE_URL") + path, process.env.M4_ADMIN_TOKEN || "", topUpBody(payment));
}

async function fundAllocation(payment: PrepaidPayment): Promise<void> {
  const path = tenantActorPath.replace("{actor_id}", segment(payment.actorId)) + "/top-up";
  const result = await call(origin("M4_PUBLIC_URL") + path, tenantToken(payment.grantId), {
    ...topUpBody(payment), expected_allocation_id: payment.allocationId,
  });
  if (!matchesAllocation(await result.json(), payment)) throw new Error("Clearinghouse confirmed a different allocation");
}

const paymentSteps = { beginPayment, verifyAllocation, fundGrant, markGrant, fundAllocation, markCredited };

/** Each remote command remains safe if the process dies before its local checkpoint. */
export async function fundVerifiedPrepaid(payment: PrepaidPayment, steps = paymentSteps): Promise<void> {
  const receipt = await steps.beginPayment(payment);
  if (receipt.creditedAt) return;
  if (!receipt.grantCreditedAt) {
    await steps.verifyAllocation(payment);
    await steps.fundGrant(payment);
    await steps.markGrant(payment.sourcePaymentId);
  }
  await steps.fundAllocation(payment);
  await steps.markCredited(payment.sourcePaymentId);
}
