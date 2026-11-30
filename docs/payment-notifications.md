# Payment notifications for worker engines

A `payment.credited` event means the clearinghouse confirmed both parts of a prepaid payment. The tenant's grant received the gross payment and the end user's allocation received its credit. Use the event to wake a job or refresh a balance display. The clearinghouse owns the balance. An invoice payment that only replenishes the grant produces no allocation event.

## Register your receiver

Send `PUT /api/v1/apps/{clientId}/billing/payment-webhook` using HTTP Basic with the app's configured backend OIDC client (`m2m_…`) and its confidential secret. Use the public app client ID in the path. Send JSON such as `{"url":"https://engine.example/payments"}`. Store the returned `signingSecret` on your server. Registration requires a public HTTPS host. Delivery connects to a validated address and never follows redirects.

Repeating the same URL returns the same key. Changing the URL issues a new key and directs queued retries to the updated receiver. A request already in flight can arrive at the previous URL. `DELETE` on the same route removes the subscription and cancels remaining queued deliveries. Events remain available through catch-up.

## Accept a delivery

The POST body contains the event. `amountUsdMicros` and `sequence` are decimal strings. `createdAt` is the UTC credit timestamp. `tenantId` and `grantId` identify the same M4 grant. Check `livemode` before acting in a live engine.

```json
{
  "type": "payment.credited",
  "eventId": "76099a8d-76c8-44bd-bd98-646ef435a782",
  "appId": "app_example",
  "tenantId": "grant_example",
  "grantId": "grant_example",
  "allocationId": "allocation_example",
  "endUserId": "user_7",
  "amountUsdMicros": "20000000",
  "currency": "USD",
  "sourcePaymentId": "pi_example",
  "livemode": false,
  "createdAt": "2026-11-30T14:00:00.000Z",
  "sequence": "1"
}
```

1. Read the original request bytes before parsing JSON. Read `Pymthouse-Signature`, shaped `t=<Unix seconds>,v1=<lowercase hex>`. Reject timestamps more than 300 seconds from your clock.
2. HMAC-SHA256 the ASCII timestamp, a period and the raw bytes using the returned signing secret as UTF-8 text. Compare digests in constant time. A [Node.js verifier](examples/verify-payment-webhook.mjs) implements these checks.
3. Store `eventId` with a uniqueness constraint in the same transaction as your local work. Return a 2xx after that transaction commits, including for a duplicate ID already processed.

After a failure, Builder retries after 30, 60, 120, 240 and 480 seconds. A sixth failure marks the delivery failed. A lost acknowledgement can deliver the same event twice. Retries keep its ID and payload and receive a fresh signature. Webhooks can arrive out of order.

## Recover after an outage

On startup, after a delivery outage, or on detecting a gap, call `GET /api/v1/apps/{clientId}/billing/payment-events?after=0&limit=50` with the same confidential client. Resume with the last saved catch-up cursor. The exclusive cursor defaults to `0`. The page size ranges from 1 to 100 and defaults to 50.

The response contains `events` in ascending app sequence, `nextCursor`, and `hasMore`. Apply the page idempotently and persist its cursor together with your local changes. Continue while `hasMore` is true. A single out-of-order webhook does not establish a catch-up cursor. During normal operation the engine receives webhooks without polling.

## Running the prototype locally

Use a disposable PostgreSQL database. Apply the bridge's `0055_clearinghouse_prepaid` migration before `0056_payment_notifications` when testing both drafts. The latter attaches a trigger and imports already-confirmed receipts. The standalone notification branch can migrate an empty database by itself. If adding the bridge to a database that already applied `0056`, apply the missing `0055` SQL explicitly, then run `SELECT attach_payment_credit_notifications();`. Drizzle skips migrations older than its latest journal timestamp. Attachment can safely be repeated.

Set `DATABASE_URL` and share a generated `PAYMENT_NOTIFICATION_SIGNING_KEY` between Builder and the local worker. Generate its 32 random bytes in hex with `node -p "require('node:crypto').randomBytes(32).toString('hex')"`. Run `npm run payments:deliver-events` in a separate process. Each worker leases one pending delivery at a time. The source transaction commits the payment event and its delivery together. Catch-up reads work even when delivery is offline or the app has no subscription.
