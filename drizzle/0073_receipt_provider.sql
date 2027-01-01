-- What carried a prepaid payment. Every receipt so far is a Stripe PaymentIntent, and the default
-- records that. stripe_account_id and payment_intent_id keep their names and now hold whichever
-- account and payment id the provider has (src/db/schema.ts: accountRef, paymentRef).
ALTER TABLE "clearinghouse_prepaid_receipts"
  ADD COLUMN IF NOT EXISTS "provider" text NOT NULL DEFAULT 'stripe';
