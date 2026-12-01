"""Usage invoices through settlement's M4 grant refill: the main $7 invoice and its failure scenarios.

The OpenMeter customer carries the `m4_grant_id` binding; the worker freezes it on the Stripe draft at
the draft/issuing hooks, and a paid invoice refills that grant (never an allocation) under
`invoice-grant:v1:sbx:om:<invoice id>`.
"""
from uuid import uuid4

import m4_proxy
import settlement as s
from common import eventually, say
from m4 import Ledger, M4Admin

GRANT_TOP_UP = "/grant/top-up"


def ledger(ctx):
    return Ledger(M4Admin(ctx["admin"], ctx["tenant"]), ctx["actor"])


def refill_ref(invoice_id):
    return f"invoice-grant:v1:sbx:om:{invoice_id}"


def grant_calls(invoice_id):
    return [e for e in m4_proxy.requests_log()
            if e["path"].endswith(GRANT_TOP_UP) and e["operation_ref"] == refill_ref(invoice_id)]


def paid_invoice(ctx):
    s.load_customer(ctx["om_customer"], ctx["tenant"])
    book = ledger(ctx)
    before = book.take()
    invoice_id, stripe_id = s.issue(ctx, ctx["om_customer"], 700, expect_grant=ctx["tenant"])
    book.expect(before, "issued invoice")
    paid_event = s.stripe_event("invoice.paid", s.take_payment(ctx, stripe_id))
    step = s.processed("stripe", "payment_status")
    s.deliver(ctx, "stripe", paid_event)
    step.wait()
    if s.invoice(invoice_id)["status"] != "paid":
        raise AssertionError("Stripe's paid event did not mark the OpenMeter invoice paid")
    book.expect(before, "paid invoice", total=7, unallocated=7)
    paid_notice = s.openmeter_event("invoice.updated", s.invoice(invoice_id))
    step = s.processed("openmeter", "grant_refill")
    s.deliver(ctx, "openmeter", paid_notice)
    step.wait()
    book.expect(before, "OpenMeter paid notification", total=7, unallocated=7)
    for source, event in (("stripe", paid_event), ("openmeter", paid_notice)):
        step = s.duplicate(source)
        s.deliver(ctx, source, event)
        step.wait()
        book.expect(before, source + " replay", total=7, unallocated=7)
    calls = grant_calls(invoice_id)
    if len(calls) != 2 or any(e["status"] != 204 for e in calls):
        raise AssertionError(f"Expected the Stripe event and the notification to send one ref twice: {calls}")
    say("PASS paid $7 invoice: grant froze on the Stripe draft, refilled the grant only (+$7 unallocated) "
        "once across the Stripe event, the OpenMeter notification and both replays.")


def refill_outage(ctx):
    customer = "om-customer-outage-" + uuid4().hex[:8]
    s.load_customer(customer, ctx["tenant"])
    book = ledger(ctx)
    invoice_id, stripe_id = s.issue(ctx, customer, 500, expect_grant=ctx["tenant"])
    before = book.take()
    paid_event = s.stripe_event("invoice.paid", s.take_payment(ctx, stripe_id))
    m4_proxy.refuse_all()
    try:
        parked = s.dead_lettered("stripe", "retry_exhausted")
        s.deliver(ctx, "stripe", paid_event)
        parked.wait(120)
    finally:
        m4_proxy.restore()
    if s.invoice(invoice_id)["status"] != "paid":
        raise AssertionError("The paid transition should land even though the refill could not")
    if not grant_calls(invoice_id) or any(e["status"] is not None for e in grant_calls(invoice_id)):
        raise AssertionError("Expected only refused refill attempts while M4 was unreachable")
    book.expect(before, "refill dead-lettered")
    # The sweep replays paid invoices older than SETTLEMENT_RECONCILE_MIN_AGE (10 minutes). Watch two
    # sweeps leave the fresh invoice alone, then age it past the window instead of waiting.
    s.Counter("settlement_reconcile_sweeps_total", outcome="ok").wait(30, by=2)
    book.expect(before, "fresh invoice left to its minimum age")
    s.backdate(invoice_id, 15 * 60)
    s.Counter("settlement_m4_grant_refills_total", outcome="refilled").wait(30)
    book.expect(before, "sweep refilled the dead-lettered invoice", total=5, unallocated=5)
    s.Counter("settlement_reconcile_sweeps_total", outcome="ok").wait(30, by=2)
    book.expect(before, "later sweeps", total=5, unallocated=5)
    applied = [e for e in grant_calls(invoice_id) if e["status"] == 204]
    if len(applied) < 2:
        raise AssertionError(f"Expected later sweeps to replay the refill ref: {applied}")
    say(f"PASS refill outage: the paid event was dead-lettered while M4 was unreachable; after restore the "
        f"sweep refilled the grant $5 once, and {len(applied) - 1} later replays of the same ref moved nothing.")


def invoice_crossover(ctx):
    customer = "om-customer-crossover-" + uuid4().hex[:8]
    s.load_customer(customer, ctx["tenant"])
    invoice_id = "usage-" + uuid4().hex
    s.load_invoice(invoice_id, customer, 700, extended="payment_processing.pending")
    book = ledger(ctx)
    before = book.take()
    event = s.stripe_event("invoice.paid", {
        "id": "in_" + uuid4().hex[:16], "status": "paid", "currency": "usd", "amount_paid": 700,
        "metadata": {"openmeter_invoice_id": invoice_id, "pymthouse_topup": "1"}})
    refused = s.dead_lettered("stripe", "m4_prepaid_crossover")
    s.deliver(ctx, "stripe", event)
    refused.wait()
    eventually(lambda: s.invoice(invoice_id)["status"] == "payment_processing", 5, "invoice to stay unpaid")
    book.expect(before, "settlement crossover")
    if grant_calls(invoice_id):
        raise AssertionError("A refused crossover must not reach M4")
    say("PASS crossover into settlement: a Stripe invoice event carrying pymthouse_topup was dead-lettered "
        "as m4_prepaid_crossover; the invoice stayed unpaid and no money moved.")
