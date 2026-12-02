"""The fixture's client for the Builder (pymthouse): signed Stripe webhooks, route registration with the
app's M2M credential, the reconcile endpoint, and durable receipt/route state read from PostgreSQL."""
import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
import secrets
import time
from urllib.parse import quote

import pg8000.native

from common import HttpStatus, request, until_reachable

BUILDER = "http://127.0.0.1:3001"
# Next.js compiles a route on its first request; allow for it.
FIRST_COMPILE_S = 240


@dataclass(frozen=True)
class Receipt:
    state: str
    attempts: int
    last_error: str | None
    grant_applied: bool
    purpose: str
    stripe_account_id: str
    amount_usd_micros: int


class Builder:
    def __init__(self, ctx):
        self.ctx = ctx

    # --- HTTP ----------------------------------------------------------------------------------------

    def _call(self, path, **kwargs):
        return until_reachable(lambda: request(BUILDER + path, timeout=FIRST_COMPILE_S, **kwargs),
                               FIRST_COMPILE_S, "Builder " + path)

    def webhook(self, event, platform=False):
        """Deliver one signed sandbox Stripe event. Answers (HTTP status, body)."""
        secret = self.ctx["stripe_platform_secret"] if platform else self.ctx["stripe_secret"]
        raw = json.dumps(event).encode()
        timestamp = str(int(time.time()))
        signature = hmac.new(secret.encode(), timestamp.encode() + b"." + raw, hashlib.sha256).hexdigest()
        try:
            body = self._call("/webhooks/stripe/sandbox", raw=raw,
                              headers={"Stripe-Signature": f"t={timestamp},v1={signature}"})
            return 200, body
        except HttpStatus as exc:
            return exc.status, exc.json()

    def register_route(self, external_user_id, actor_id, allocation_id):
        """PUT the end user's sandbox route with the app's M2M Basic credential."""
        basic = base64.b64encode(f"{self.ctx['m2m_client']}:{self.ctx['m2m_secret']}".encode()).decode()
        path = (f"/api/v1/apps/{quote(self.ctx['client'], safe='')}/users/"
                f"{quote(external_user_id, safe='')}/clearinghouse-route")
        answer = self._call(path, method="PUT", headers={"Authorization": "Basic " + basic},
                            payload={"livemode": False, "actor_id": actor_id, "allocation_id": allocation_id})
        expected = {"externalUserId": external_user_id, "livemode": False, "tenant_id": self.ctx["tenant"],
                    "actor_id": actor_id, "allocation_id": allocation_id}
        if {key: answer.get(key) for key in expected} != expected:
            raise AssertionError(f"Route registration answered {answer}")
        return answer

    def reconcile(self):
        return self._call("/api/internal/clearinghouse/reconcile", method="POST", payload={},
                          headers={"Authorization": "Bearer " + self.ctx["cron_secret"]})

    # --- PostgreSQL ----------------------------------------------------------------------------------

    def _db(self):
        return pg8000.native.Connection(user="e2e", password=self.ctx["db_password"], host="postgres",
                                        database="e2e")

    def _query(self, sql, **params):
        db = self._db()
        try:
            return db.run(sql, **params)
        finally:
            db.close()

    def route(self, external_user_id):
        rows = self._query("SELECT tenant_id, actor_id, allocation_id FROM clearinghouse_payment_routes "
                           "WHERE app_id = :app AND payer_id = :payer AND livemode = false",
                           app=self.ctx["app"], payer=external_user_id)
        if not rows:
            raise AssertionError(f"No sandbox route for {external_user_id}")
        tenant, actor, allocation = rows[0]
        return {"tenant_id": tenant, "actor_id": actor, "allocation_id": allocation}

    def sandbox_tenant(self):
        """The app owner's sandbox tenant (docs/adr-owner-tenants.md), or None while it has none."""
        rows = self._query("SELECT t.tenant_id FROM owner_clearinghouse_tenants t "
                           "JOIN developer_apps a ON a.owner_id = t.owner_id "
                           "WHERE a.id = :app AND t.livemode = false",
                           app=self.ctx["app"])
        return rows[0][0] if rows else None

    def receipt(self, pi, account=None):
        rows = self._query(
            "SELECT state, attempts, last_error, grant_applied_at IS NOT NULL, purpose, stripe_account_id, "
            "amount_usd_micros FROM clearinghouse_prepaid_receipts WHERE livemode = false "
            "AND stripe_account_id = :account AND payment_intent_id = :pi",
            account=account or self.ctx["account"], pi=pi)
        return Receipt(*rows[0]) if rows else None

    def make_due(self, pi, account=None):
        """Fast-forward the receipt's backoff clock: the one test-only write to bridge state. Reconcile then
        leases it as it would once `next_attempt_at` passed."""
        self._query("UPDATE clearinghouse_prepaid_receipts SET next_attempt_at = now() - interval '1 second' "
                    "WHERE livemode = false AND stripe_account_id = :account AND payment_intent_id = :pi",
                    account=account or self.ctx["account"], pi=pi)


# --- Stripe events as Checkout pins them ------------------------------------------------------------------

def new_payment_intent():
    return "pi_" + secrets.token_hex(10)


def end_user_metadata(ctx, external_user_id, route, cents):
    """What Checkout pins for an end user of an m4 app (prepaidPaymentMetadata + the top-up fields), taken
    from the route registered in PostgreSQL rather than from the fixture's own records."""
    return {"pymthouse_topup": "1", "amount_usd_micros": str(cents * 10_000), "client_id": ctx["client"],
            "external_user_id": external_user_id, "pymthouse_credit_authority": "m4",
            "m4_purpose": "end_user_prepaid", "m4_payer_id": external_user_id,
            "m4_tenant_id": route["tenant_id"], "m4_actor_id": route["actor_id"],
            "m4_allocation_id": route["allocation_id"]}


def owner_metadata(ctx, tenant_id, cents):
    owner = ctx["owner"]
    return {"pymthouse_topup": "1", "amount_usd_micros": str(cents * 10_000), "client_id": ctx["client"],
            "owner_user_id": owner, "pymthouse_credit_authority": "m4",
            "m4_purpose": "developer_grant_funding", "m4_payer_id": "owner:" + owner, "m4_tenant_id": tenant_id}


def payment_events(pi, cents, metadata, account=None):
    """The Checkout session and PaymentIntent events Stripe sends for one captured payment."""
    def event(kind, obj):
        value = {"id": "evt_" + secrets.token_hex(8), "type": kind, "livemode": False,
                 "data": {"object": obj}}
        if account:
            value["account"] = account
        return value
    checkout = event("checkout.session.completed", {
        "id": "cs_" + secrets.token_hex(8), "mode": "payment", "payment_status": "paid", "payment_intent": pi,
        "amount_total": cents, "currency": "usd", "metadata": metadata})
    intent = event("payment_intent.succeeded", {
        "id": pi, "status": "succeeded", "amount_received": cents, "currency": "usd", "metadata": metadata})
    return checkout, intent


def receipt_id(ctx, pi, account=None):
    return f"sbx:{account or ctx['account']}:{pi}"


def operation_ref(kind, pi, account):
    """The shared `<kind>:v1:<plane>:<scope>:<id>` contract, computed independently of the bridges."""
    return f"{kind}:v1:sbx:{account}:{pi}"
