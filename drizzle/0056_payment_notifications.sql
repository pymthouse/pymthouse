CREATE TABLE payment_credit_streams (
  app_id text PRIMARY KEY REFERENCES developer_apps(id) ON DELETE CASCADE,
  last_sequence bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE payment_webhook_subscriptions (
  app_id text PRIMARY KEY REFERENCES developer_apps(id) ON DELETE CASCADE,
  url text NOT NULL,
  signing_nonce uuid NOT NULL DEFAULT gen_random_uuid()
);
--> statement-breakpoint
CREATE TABLE payment_credit_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id text NOT NULL REFERENCES developer_apps(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  grant_id text NOT NULL,
  allocation_id text NOT NULL,
  end_user_id text NOT NULL,
  amount_usd_micros bigint NOT NULL CHECK (amount_usd_micros > 0),
  currency text NOT NULL CHECK (currency = 'USD'),
  source_payment_id text NOT NULL UNIQUE,
  livemode boolean NOT NULL,
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX payment_credit_events_app_sequence ON payment_credit_events(app_id, sequence);
--> statement-breakpoint
CREATE TABLE payment_webhook_deliveries (
  event_id uuid PRIMARY KEY REFERENCES payment_credit_events(event_id) ON DELETE CASCADE,
  app_id text NOT NULL REFERENCES payment_webhook_subscriptions(app_id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX payment_webhook_due ON payment_webhook_deliveries(available_at, event_id)
  WHERE state = 'pending';
--> statement-breakpoint
-- The bridge supplies a clearinghouse_prepaid_receipts row. The polymorphic
-- argument lets this migration install independently of the bridge prototype.
CREATE FUNCTION append_confirmed_payment_event(receipt anyelement) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  next_sequence bigint;
  new_event_id uuid;
BEGIN
  IF receipt.credited_at IS NULL OR receipt.grant_credited_at IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM payment_credit_events WHERE source_payment_id = receipt.source_payment_id)
    THEN RETURN;
  END IF;

  -- This row lock lasts through COMMIT. An app's next visible cursor cannot
  -- overtake an uncommitted insert, including across concurrent webhook retries.
  INSERT INTO payment_credit_streams (app_id, last_sequence) VALUES (receipt.app_id, 1)
    ON CONFLICT (app_id) DO UPDATE SET last_sequence = payment_credit_streams.last_sequence + 1
    RETURNING last_sequence INTO next_sequence;
  INSERT INTO payment_credit_events (app_id, sequence, grant_id, allocation_id, end_user_id,
      amount_usd_micros, currency, source_payment_id, livemode, created_at)
    VALUES (receipt.app_id, next_sequence, receipt.grant_id, receipt.allocation_id,
      receipt.end_user_id, receipt.amount_usd_micros, receipt.currency, receipt.source_payment_id,
      receipt.livemode, receipt.credited_at)
    ON CONFLICT (source_payment_id) DO NOTHING RETURNING event_id INTO new_event_id;

  IF new_event_id IS NOT NULL THEN
    INSERT INTO payment_webhook_deliveries (event_id, app_id)
      SELECT new_event_id, sub.app_id FROM payment_webhook_subscriptions sub
      WHERE sub.app_id = receipt.app_id FOR KEY SHARE;
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION capture_confirmed_payment_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM append_confirmed_payment_event(NEW);
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Install the trigger and backfill while excluding concurrent writes to its source.
-- The same function can attach to a bridge added after this standalone migration.
CREATE FUNCTION attach_payment_credit_notifications() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  LOCK TABLE clearinghouse_prepaid_receipts IN SHARE ROW EXCLUSIVE MODE;
  CREATE OR REPLACE TRIGGER enqueue_paid_allocation
    AFTER INSERT OR UPDATE OF credited_at ON clearinghouse_prepaid_receipts
    FOR EACH ROW WHEN (NEW.credited_at IS NOT NULL AND NEW.grant_credited_at IS NOT NULL)
    EXECUTE FUNCTION capture_confirmed_payment_event();
  PERFORM append_confirmed_payment_event(r)
    FROM clearinghouse_prepaid_receipts r
    WHERE r.credited_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM payment_credit_events e WHERE e.source_payment_id = r.source_payment_id
    )
    ORDER BY r.app_id, r.credited_at, r.source_payment_id;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('clearinghouse_prepaid_receipts') IS NOT NULL THEN
    PERFORM attach_payment_credit_notifications();
  END IF;
END $$;
