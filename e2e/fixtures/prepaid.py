"""Prepaid funding through pymthouse's M4 bridge: the main $20 payment and its failure scenarios.

Every payment is a signed sandbox Stripe event whose metadata is what Checkout pins from the route the
app registered (read back from PostgreSQL). Money is read from M4 directly; receipt state from
PostgreSQL. Faults are injected with the M4 proxy, which only sits between the bridges and M4.
"""
from uuid import uuid4

import m4_proxy
from common import say
from m4 import Ledger, M4Admin, balances
from pymthouse import (Builder, end_user_metadata, new_payment_intent, operation_ref, owner_metadata,
                       payment_events, receipt_id)

GRANT_LEG = "/grant/top-up"
ALLOCATION_LEG = "/allocation/top-up"


def admin(ctx):
    return M4Admin(ctx["admin"], ctx["tenant"])


def end_user(builder, m4, name):
    """A new end user holding a zero-amount allocation, registered through the app's M2M route API."""
    user, actor = f"e2e-{name}-{uuid4().hex[:8]}", f"{name}-{uuid4().hex[:8]}"
    allocation = m4.allot(actor, 0, "allot-" + actor)["allocation_id"]
    builder.register_route(user, actor, allocation)
    return user, actor, allocation


def pay(ctx, builder, user, cents):
    pi = new_payment_intent()
    metadata = end_user_metadata(ctx, user, builder.route(user), cents)
    return pi, payment_events(pi, cents, metadata, ctx["account"])


def expect_answer(builder, event, status, what, **body):
    got_status, got = builder.webhook(event)
    if got_status != status or any(got.get(k) != v for k, v in body.items()):
        raise AssertionError(f"{what}: expected HTTP {status} {body}, got HTTP {got_status} {got}")
    return got


def expect_receipt(builder, pi, what, state, grant_applied=None, account=None, **fields):
    receipt = builder.receipt(pi, account)
    if receipt is None or receipt.state != state or (
            grant_applied is not None and receipt.grant_applied != grant_applied) or any(
            getattr(receipt, k) != v for k, v in fields.items()):
        raise AssertionError(f"{what}: expected receipt {state} (grant applied {grant_applied}, {fields}), "
                             f"got {receipt}")
    return receipt


def proxied(path, ref):
    return [entry for entry in m4_proxy.requests_log()
            if entry["method"] == "POST" and entry["path"].endswith(path) and entry["operation_ref"] == ref]


def replays_are_noops(builder, ledger, before, events, what):
    for event in events:
        expect_answer(builder, event, 200, what + " replay", credited=True)
    ledger.expect(before, what + " after replays")


# --- main payment -------------------------------------------------------------------------------------

def main(ctx):
    builder = Builder(ctx)
    route = builder.route(ctx["end_user"])
    if route != {"tenant_id": ctx["tenant"], "actor_id": ctx["actor"], "allocation_id": ctx["allocation"]}:
        raise AssertionError(f"Registered route {route} is not the seeded allocation")
    before = balances(ctx)
    if before != (5, 4, 1, 0):
        raise AssertionError(f"Seed balances {before}")
    pi, (checkout, intent) = pay(ctx, builder, ctx["end_user"], 2000)
    for event in (checkout, intent, checkout, intent):
        expect_answer(builder, event, 200, "prepaid $20", credited=True)
        actual = balances(ctx)
        if actual != (25, 4, 21, 0):
            raise AssertionError(f"Prepaid balances {actual}")
    expect_receipt(builder, pi, "prepaid $20", "completed", True, attempts=0, amount_usd_micros=20_000_000)
    say("PASS prepaid $20 gross and both webhook replays: grant $25, unallocated $4, actor $21; receipt completed.")


# --- (a) M4 unreachable during the webhook -------------------------------------------------------------

def m4_unreachable(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    user, actor, _ = end_user(builder, m4, "outage")
    ledger = Ledger(m4, actor)
    before = ledger.take()
    pi, (checkout, intent) = pay(ctx, builder, user, 500)
    m4_proxy.refuse_all()
    try:
        for event in (intent, checkout):
            expect_answer(builder, event, 500, "webhook while M4 is unreachable", error="handler_failed")
        expect_receipt(builder, pi, "M4 unreachable", "retry_due", False, attempts=2)
        ledger.expect(before, "M4 unreachable")
    finally:
        m4_proxy.restore()
    builder.reconcile()
    expect_receipt(builder, pi, "reconcile inside the backoff", "retry_due", False, attempts=2)
    builder.make_due(pi)
    summary = builder.reconcile()
    if summary.get("completed", 0) < 1:
        raise AssertionError(f"Reconcile summary {summary}")
    expect_receipt(builder, pi, "reconciled after the outage", "completed", True)
    after = ledger.expect(before, "reconciled after the outage", total=5, available={actor: 5})
    replays_are_noops(builder, ledger, after, (checkout, intent), "reconciled payment")
    say("PASS M4 unreachable: webhook 500, receipt retry_due without money moving; after restore, reconcile "
        "completed it and moved $5 to the grant and the allocation once.")


# --- (b) a lost answer and a failed second leg -------------------------------------------------------------

def split_legs(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    user, actor, _ = end_user(builder, m4, "legs")
    ledger = Ledger(m4, actor)
    account = ctx["account"]

    # The grant leg reaches M4, which applies it, but its answer never comes back.
    before = ledger.take()
    pi, events = pay(ctx, builder, user, 600)
    m4_proxy.inject({"method": "POST", "path": GRANT_LEG + "$", "action": "drop_response", "times": 1})
    try:
        expect_answer(builder, events[1], 500, "lost grant answer", error="handler_failed")
    finally:
        m4_proxy.restore()
    expect_receipt(builder, pi, "lost grant answer", "retry_due", False, attempts=1)
    ledger.expect(before, "lost grant answer", total=6, unallocated=6)
    builder.make_due(pi)
    builder.reconcile()
    expect_receipt(builder, pi, "lost grant answer reconciled", "completed", True)
    after = ledger.expect(before, "lost grant answer reconciled", total=6, available={actor: 6})
    grant_ref = operation_ref("prepaid-grant", pi, account)
    sent = proxied(GRANT_LEG, grant_ref)
    if [e["status"] for e in sent] != [204, 204]:
        raise AssertionError(f"Expected the same grant ref twice, both answered by M4: {sent}")
    replays_are_noops(builder, ledger, after, events, "lost grant answer")

    # The grant leg is checkpointed (grant_applied_at), then the allocation leg cannot reach M4.
    before = ledger.take()
    pi, events = pay(ctx, builder, user, 200)
    m4_proxy.inject({"method": "POST", "path": ALLOCATION_LEG + "$", "action": "refuse", "times": 1})
    try:
        expect_answer(builder, events[1], 500, "allocation leg unreachable", error="handler_failed")
    finally:
        m4_proxy.restore()
    expect_receipt(builder, pi, "allocation leg unreachable", "retry_due", True, attempts=1)
    ledger.expect(before, "allocation leg unreachable", total=2, unallocated=2)
    builder.make_due(pi)
    builder.reconcile()
    expect_receipt(builder, pi, "allocation leg reconciled", "completed", True)
    after = ledger.expect(before, "allocation leg reconciled", total=2, available={actor: 2})
    grants = proxied(GRANT_LEG, operation_ref("prepaid-grant", pi, account))
    allots = proxied(ALLOCATION_LEG, operation_ref("prepaid-alloc", pi, account))
    if len(grants) != 1 or [e["status"] for e in allots] != [None, 200]:
        raise AssertionError(f"Expected one grant leg and a refused then applied allocation leg: {grants} {allots}")
    replays_are_noops(builder, ledger, after, events, "allocation leg")
    say("PASS split legs: a lost grant answer was replayed under the same ref and M4 applied it once; a "
        "checkpointed grant was not resent when only the allocation leg failed. Each payment moved once.")


# --- (c) the allocation is replaced without re-registering the route ---------------------------------------

def replace_allocation(m4, actor):
    m4.revoke(actor)
    return m4.allot(actor, 0, "reallot-" + uuid4().hex)["allocation_id"]


def replaced_allocation(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    account = ctx["account"]

    # Replaced before the payment: the bridge's pre-check finds another allocation and moves nothing.
    user1, actor1, first1 = end_user(builder, m4, "replaced")
    second1 = replace_allocation(m4, actor1)
    ledger = Ledger(m4, actor1)
    before = ledger.take()
    pi1, events = pay(ctx, builder, user1, 400)
    if builder.route(user1)["allocation_id"] != first1:
        raise AssertionError("The route should still pin the replaced allocation")
    expect_answer(builder, events[1], 200, "replaced before payment", credited=False, needsOperator=True)
    expect_receipt(builder, pi1, "replaced before payment", "needs_operator", False)
    ledger.expect(before, "replaced before payment")
    if proxied(GRANT_LEG, operation_ref("prepaid-grant", pi1, account)):
        raise AssertionError("The grant leg must not run once the pre-check fails")

    # Replaced between the legs: the grant is funded, then M4 refuses the allocation leg by its
    # expected_allocation_id, and the gross amount stays unallocated in the grant.
    user2, actor2, first2 = end_user(builder, m4, "between")
    grant_only = Ledger(m4)
    funded = grant_only.take()
    pi2, events = pay(ctx, builder, user2, 400)
    m4_proxy.inject({"method": "POST", "path": ALLOCATION_LEG + "$", "action": "refuse", "times": 1})
    try:
        expect_answer(builder, events[1], 500, "allocation leg before the swap", error="handler_failed")
    finally:
        m4_proxy.restore()
    expect_receipt(builder, pi2, "allocation leg before the swap", "retry_due", True)
    grant_only.expect(funded, "grant leg before the swap", total=4, unallocated=4)
    second2 = replace_allocation(m4, actor2)
    ledger = Ledger(m4, actor1, actor2)
    before = ledger.take()
    builder.make_due(pi2)
    builder.reconcile()
    expect_receipt(builder, pi2, "replaced between legs", "needs_operator", True)
    refused = proxied(ALLOCATION_LEG, operation_ref("prepaid-alloc", pi2, account))
    if [e["status"] for e in refused] != [None, 400]:
        raise AssertionError(f"Expected M4 to refuse the allocation leg with 400: {refused}")
    ledger.expect(before, "replaced between legs")
    # The gross $4 is in the grant, unallocated, and the new allocation received none of it.
    grant_only.expect(funded, "replaced between legs", total=4, unallocated=4)
    for actor, first in ((actor1, first1), (actor2, first2)):
        if m4.allocation(actor).allocation_id == first:
            raise AssertionError(f"{actor} still holds {first}")

    # The operator re-registers each user's new allocation, then releases the parked receipts.
    builder.register_route(user1, actor1, second1)
    builder.register_route(user2, actor2, second2)
    say("Replaced allocations parked both receipts in needs_operator; $4 of the second payment sits "
        "unallocated in the grant. Routes re-registered; releasing.")
    return {"replaced": {"pis": [pi1, pi2], "actors": [actor1, actor2],
                         "release": [receipt_id(ctx, pi1), receipt_id(ctx, pi2)]}}


def replaced_allocation_released(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    state = ctx["replaced"]
    pi1, pi2 = state["pis"]
    for pi in state["pis"]:
        receipt = expect_receipt(builder, pi, "released", "retry_due")
        if "released by e2e-operator" not in (receipt.last_error or ""):
            raise AssertionError(f"Release did not record the operator: {receipt.last_error}")
    ledger = Ledger(m4, *state["actors"])
    before = ledger.take()
    builder.reconcile()
    # A receipt replays the ids its payment pinned; re-registering the route does not repoint it.
    expect_receipt(builder, pi1, "released receipt replayed", "needs_operator", False)
    expect_receipt(builder, pi2, "released receipt replayed", "needs_operator", True)
    refused = proxied(ALLOCATION_LEG, operation_ref("prepaid-alloc", pi2, ctx["account"]))
    if [e["status"] for e in refused] != [None, 400, 400]:
        raise AssertionError(f"Expected a second 400 for the pinned allocation: {refused}")
    ledger.expect(before, "released receipts replayed")
    say("PASS replaced allocation: before payment the pre-check parks the receipt with no money moved; "
        "between legs M4 refuses the allocation leg (400, expected_allocation_id) and the gross stays "
        "unallocated. After re-registering and releasing, both replay their pinned allocation and return "
        "to needs_operator; nothing moves.")


# --- (d) owner top-up ----------------------------------------------------------------------------------

def owner_top_up(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    tenant = builder.sandbox_tenant()
    if tenant != ctx["tenant"]:
        raise AssertionError(f"App sandbox plane is bound to {tenant}")
    ledger = Ledger(m4, ctx["actor"])
    before = ledger.take()
    pi = new_payment_intent()
    checkout, intent = payment_events(pi, 300, owner_metadata(ctx, tenant, 300))
    for event in (checkout, intent, checkout, intent):
        got_status, got = builder.webhook(event, platform=True)
        if got_status != 200 or not got.get("credited"):
            raise AssertionError(f"Owner top-up answered HTTP {got_status} {got}")
        ledger.expect(before, "owner top-up", total=3, unallocated=3)
    expect_receipt(builder, pi, "owner top-up", "completed", True, account="platform",
                   purpose="developer_grant_funding")
    if proxied(ALLOCATION_LEG, operation_ref("prepaid-alloc", pi, "platform")):
        raise AssertionError("An owner top-up must not call the allocation leg")
    say("PASS owner top-up: $3 funded the grant only (unallocated +$3), once across Checkout, PaymentIntent "
        "and replays; no allocation changed.")


# --- (f) crossover: an invoice payment presented as prepaid -------------------------------------------------

def prepaid_crossover(ctx):
    builder, m4 = Builder(ctx), admin(ctx)
    ledger = Ledger(m4, ctx["actor"])
    before = ledger.take()
    pi = new_payment_intent()
    metadata = {**end_user_metadata(ctx, ctx["end_user"], builder.route(ctx["end_user"]), 700),
                "openmeter_invoice_id": "usage-crossover"}
    _, intent = payment_events(pi, 700, metadata, ctx["account"])
    expect_answer(builder, intent, 400, "invoice payment sent to pymthouse", error="invalid_prepaid_payment")
    if builder.receipt(pi) is not None:
        raise AssertionError("A refused crossover must not open a receipt")
    ledger.expect(before, "prepaid crossover")
    say("PASS crossover into pymthouse: a prepaid PaymentIntent carrying openmeter_invoice_id was refused "
        "(400) with no receipt and no money moved.")
