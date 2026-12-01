"""In-network actions behind dev mode (`python e2e/run.py --dev` and `python e2e/dev.py`).

Dev mode keeps one demo tenant whose actors are allotted through the tenant's work engine (by the tenant
app at sign-in, or `dev.py allot`), so the engine, not this fixture, keeps their allocation keys. Each action reads balances the way the test
stages do: M4's private admin API directly, and receipts from the Builder's PostgreSQL.
"""
import base64
from decimal import Decimal
from urllib.parse import quote

import settlement as s
from common import bearer, request, say, until_reachable
from m4 import M4Admin
from pymthouse import BUILDER, Builder, FIRST_COMPILE_S
from seed import discover_controller
from usage import publish_ticket, verify_signer

ENGINE = "http://engine:8080"
BATTERIES_MANAGEMENT = "http://batteries:8081"
BATTERIES_TOKEN_HEADER = "Livepeer-Clearinghouse-Token"


def _money(value):
    return str(Decimal(str(value)))


def _admin(ctx):
    return M4Admin(ctx["admin"], ctx["tenant"])


def seed(ctx, grant_usd="0"):
    """Onboard the demo tenant. Its admin key, shown once, is what the tenant's work engine holds."""
    m4 = M4Admin(ctx["admin"])
    controller = discover_controller(m4)
    tenant = m4.onboard("Dev demo tenant", _money(grant_usd), "dev-onboard")
    say(f"Onboarded the demo M4 tenant {tenant['tenant_id']} with a ${grant_usd} grant.")
    return {"tenant": tenant["tenant_id"], "tenant_token": tenant["admin_key"]["token"],
            "controller": controller}


def engine_keys(ctx, actor):
    """The work engine's own keys the tenant app needs: a read-only auditor key and `actor`'s access key.
    Each is shown once; a repeat answers without its token, so the caller keeps them."""
    def issue(kind, actor_id, ref):
        answer = until_reachable(lambda: request(ENGINE + "/v1/keys", {
            "kind": kind, "actor_id": actor_id, "tenant_id": ctx["tenant"], "operation_ref": ref},
            bearer(ctx["engine_admin"])), 60, "the tenant work engine")
        if not answer.get("token"):
            raise RuntimeError(f"The work engine replayed {ref} without its token; start a new dev project")
        return answer["token"]
    return {"engine_reader": issue("auditor", "dev-auditor", "dev-auditor-key"),
            "engine_tenant_admin": issue("tenant_admin", "dev-tenant-backend", "dev-tenant-admin-key"),
            "engine_actor_key": issue("actor", actor, "dev-actor-key-" + actor)}


def allot(ctx, actor):
    """Allot `actor` $0 through the work engine's own allocation route (the key M4 hands over stays in the
    engine's SecretStore), then register its PymtHouse route, as the tenant app does at sign-in."""
    record = request(f"{ENGINE}/v1/actors/{quote(actor, safe='')}/allocation",
                     {"amount": {"amount": "0", "currency": "USD"}, "label": actor,
                      "operation_ref": "dev-allot-" + actor}, bearer(ctx["engine_tenant_admin"]))
    if record.get("credential_custody") != "secret_store":
        raise AssertionError(f"The work engine did not keep {actor}'s key: {record}")
    register_route(ctx, actor, record["allocation_id"])
    return {}


def register_route(ctx, user, allocation):
    """PUT `user`'s sandbox route (its actor is the user id) with the app's M2M credential, as the tenant
    backend does; M4 confirms the actor holds `allocation`."""
    Builder(ctx).register_route(user, user, allocation)
    say(f"Registered {user}'s sandbox route to allocation {allocation}.")
    return {}


def status(ctx):
    m4 = _admin(ctx)
    grant = m4.grant()
    actors = []
    for row in request(m4._tenant("/actors"), headers=m4.headers):
        if not row.get("allocation"):
            continue
        allocation = m4.allocation(row["actor_id"])
        actors.append({"actor": row["actor_id"], "allocation": allocation.allocation_id,
                       "status": allocation.status, "granted": str(allocation.granted),
                       "spent": str(allocation.spent), "available": str(allocation.available)})
    receipts = Builder(ctx)._query(
        "SELECT CASE WHEN livemode THEN 'live' ELSE 'sbx' END || ':' || stripe_account_id || ':' || "
        "payment_intent_id, purpose, payer_id, amount_usd_micros, state, attempts, "
        "coalesce(last_error, ''), updated_at::text FROM clearinghouse_prepaid_receipts "
        "WHERE app_id = :app ORDER BY created_at", app=ctx["app"])
    return {"grant": {"total": str(grant.total), "unallocated": str(grant.unallocated)}, "actors": actors,
            "receipts": [{"receipt": r[0], "purpose": r[1], "payer": r[2],
                          "usd": str(Decimal(r[3]) / 1_000_000), "state": r[4], "attempts": r[5],
                          "last_error": r[6][:80], "updated": r[7]} for r in receipts]}


def _usage_key(ctx, actor, allocation_id):
    """A Batteries key of the harness's own on `actor`'s allocation. The work engine keeps the key it was
    handed and never shows it, so usage simulation authorizes with a second key Batteries issues for the
    same allocation; spending through it debits that allocation exactly as the engine's key would."""
    known = ctx.get("usage_keys", {}).get(actor)
    if known and known["allocation"] == allocation_id:
        return known["key"], {}
    answer = request(BATTERIES_MANAGEMENT + "/v1/api-keys", {"allocation_id": allocation_id,
                                                           "name": "dev usage " + actor},
                     {BATTERIES_TOKEN_HEADER: ctx["batteries_token"],
                      "Idempotency-Key": f"dev-usage-key-{allocation_id}"})
    key = answer["api_key"]
    keys = {**ctx.get("usage_keys", {}), actor: {"allocation": allocation_id, "key": key}}
    return key, {"usage_keys": keys}


def usage(ctx, actor, usd_amount):
    """Debit `actor` by one simulated signed ticket of `usd_amount`."""
    m4 = _admin(ctx)
    before = m4.allocation(actor)
    key, learned = _usage_key(ctx, actor, before.allocation_id)
    event_id, _ = publish_ticket(ctx, actor, key, _money(usd_amount), verify_signer())
    after = m4.allocation(actor)
    say(f"Published ticket {event_id}: {actor} available {before.available} -> {after.available} USD, "
        f"spent {before.spent} -> {after.spent} USD.")
    return learned


def invoice(ctx, usd_amount):
    """Issue and pay one sandbox usage invoice through settlement, as the invoice stage does: the worker
    drafts it on stripefake (freezing m4_grant_id), finalizes it, and the paid event refills the grant."""
    cents = int(Decimal(str(usd_amount)) * 100)
    s.load_customer(ctx["om_customer"], ctx["tenant"])
    before = _admin(ctx).grant()
    invoice_id, stripe_id = s.issue(ctx, ctx["om_customer"], cents, expect_grant=ctx["tenant"])
    step = s.processed("stripe", "payment_status")
    s.deliver(ctx, "stripe", s.stripe_event("invoice.paid", s.take_payment(ctx, stripe_id)))
    step.wait()
    after = _admin(ctx).grant()
    say(f"Paid usage invoice {invoice_id} for ${usd_amount}: grant total {before.total} -> {after.total}, "
        f"unallocated {before.unallocated} -> {after.unallocated} USD.")
    return {}


def checkout(ctx, user, usd_amount):
    """Ask PymtHouse for a Stripe Checkout URL that tops up `user`, as the tenant backend does."""
    basic = base64.b64encode(f"{ctx['m2m_client']}:{ctx['m2m_secret']}".encode()).decode()
    path = f"/api/v1/apps/{quote(ctx['client'], safe='')}/billing/wallet/top-up"
    answer = until_reachable(lambda: request(BUILDER + path, {
        "amountUsd": _money(usd_amount), "externalUserId": user}, {"Authorization": "Basic " + basic},
        timeout=FIRST_COMPILE_S), FIRST_COMPILE_S, "Builder " + path)
    return {"last_checkout": {"user": user, "usd": _money(usd_amount), "url": answer["checkoutUrl"],
                              "session": answer["sessionId"]}}


def reconcile(ctx):
    say(f"Reconcile answered {Builder(ctx).reconcile()}")
    return {}


def balance(ctx, actor):
    """One actor's allocation, for the host's wait-for-credit checks."""
    allocation = _admin(ctx).allocation(actor)
    return {"last_balance": {"actor": actor, "allocation": allocation.allocation_id,
                             "available": str(allocation.available), "granted": str(allocation.granted)}}


ACTIONS = {
    "dev-seed": seed,
    "dev-engine-keys": engine_keys,
    "dev-register-route": register_route,
    "dev-allot": allot,
    "dev-status": status,
    "dev-usage": usage,
    "dev-invoice": invoice,
    "dev-checkout": checkout,
    "dev-reconcile": reconcile,
    "dev-balance": balance,
}
