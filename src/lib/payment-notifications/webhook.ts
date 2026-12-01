import { createHmac } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { assertSafeJwksUri } from "@/lib/oidc/jwks-fetch";

export function signingRoot() {
  const root = process.env.PAYMENT_NOTIFICATION_SIGNING_KEY;
  if (!root || !/^[0-9a-f]{64}$/i.test(root)) {
    throw new Error("PAYMENT_NOTIFICATION_SIGNING_KEY must be a 32-byte hex key");
  }
  return Buffer.from(root, "hex");
}

export function subscriptionSecret(root: Buffer, appId: string, nonce: string) {
  return createHmac("sha256", root).update(JSON.stringify(["payment-webhook-v1", appId, nonce]))
    .digest("base64url");
}

export function signNotification(secret: string, body: string, timestamp: number) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

export function parseWebhookUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

export async function postPaymentWebhook(url: string, body: string, signature: string) {
  if (!parseWebhookUrl(url)) throw new Error("Invalid payment webhook URL");
  // Re-resolve each attempt, validate every address, then connect only to the
  // checked peer. Preserve the original host for certificate verification and SNI.
  const target = await assertSafeJwksUri(url);
  const address = target.dnsRecords[0];
  return new Promise<boolean>((resolve, reject) => {
    const req = request({
      hostname: address.address,
      port: target.url.port || 443,
      servername: isIP(target.url.hostname) ? undefined : target.url.hostname,
      path: target.url.pathname + target.url.search,
      method: "POST",
      agent: false,
      signal: AbortSignal.timeout(10_000),
      headers: {
        host: target.url.host,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "pymthouse-signature": signature,
      },
    }, response => {
      const status = response.statusCode ?? 0;
      response.destroy();
      resolve(status >= 200 && status < 300);
    });
    req.once("error", reject);
    req.end(body);
  });
}
