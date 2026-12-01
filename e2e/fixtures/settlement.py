"""The fixture's client for settlement: the OpenMeter fixture's controls, stripefake, signed webhook
delivery through the producer, and the worker's Prometheus counters."""
import base64
import hashlib
import hmac
import json
import re
import time
from urllib.parse import quote, urlencode
from urllib.request import urlopen
from uuid import uuid4

from common import eventually, request, until_reachable

OPENMETER = "http://openmeter:8888"
STRIPEFAKE = "http://stripefake:12111/v1/"
PRODUCER = "http://producer:8080/webhooks/"
WORKER_METRICS = "http://127.0.0.1:8181/metrics"
CONNECT_ACCOUNT = "acct_e2e_invoice"


# --- OpenMeter fixture ----------------------------------------------------------------------------------

def load_customer(customer_id, grant_id=None):
    """An OpenMeter customer on the sandbox plane, settled on the developer's Connect account. A grant
    id is the `m4_grant_id` binding pymthouse stamps when the tenant registers its users."""
    metadata = {"stripe_livemode": "false", "stripe_charge_model": "direct",
                "stripe_connect_account_id": CONNECT_ACCOUNT}
    if grant_id:
        metadata["m4_grant_id"] = grant_id
    request(OPENMETER + "/_fixture/customers", {"id": customer_id, "key": customer_id, "metadata": metadata})


def load_invoice(invoice_id, customer_id, cents, extended="draft.sync"):
    status = extended.split(".", 1)[0]
    total = f"{cents // 100}.{cents % 100:02d}"
    request(OPENMETER + "/_fixture/invoices", {
        "id": invoice_id, "currency": "USD", "status": status, "statusDetails": {"extendedStatus": extended},
        "customer": {"id": customer_id, "key": customer_id, "name": "E2E usage customer"},
        "totals": {"total": total},
        "lines": [{"id": "line-" + invoice_id, "name": "Local signed-ticket usage", "status": "valid",
                   "currency": "USD", "totals": {"total": total}}],
        "externalIds": {}, "metadata": {"stripe_livemode": "false"}})


def invoice(invoice_id):
    return request(f"{OPENMETER}/api/v1/billing/invoices/{quote(invoice_id, safe='')}")


def backdate(invoice_id, seconds):
    request(f"{OPENMETER}/_fixture/invoices/{quote(invoice_id, safe='')}/backdate", {"seconds": seconds})


# --- stripefake -----------------------------------------------------------------------------------------

def _stripe(ctx, method, path, fields=None, key=None):
    headers = {"Authorization": "Bearer " + ctx["stripe_key"], "Stripe-Account": CONNECT_ACCOUNT,
               "Content-Type": "application/x-www-form-urlencoded"}
    if key:
        headers["Idempotency-Key"] = key
    data = urlencode(fields or {}).encode() if method == "POST" else None
    return request(STRIPEFAKE + path, raw=data, headers=headers, method=method)


def stripe_invoice(ctx, stripe_id):
    return _stripe(ctx, "GET", "invoices/" + stripe_id)


def take_payment(ctx, stripe_id):
    """stripefake collects an open invoice on its next finalize, the way the customer's card is charged."""
    paid = _stripe(ctx, "POST", f"invoices/{stripe_id}/finalize", key="pay-" + stripe_id)
    if paid["status"] != "paid" or paid["amount_paid"] != paid["total"]:
        raise AssertionError(f"stripefake did not take payment for {stripe_id}: {paid['status']}")
    return paid


# --- producer -------------------------------------------------------------------------------------------

def stripe_event(kind, obj):
    return {"id": "evt_" + uuid4().hex, "type": kind, "livemode": False, "account": CONNECT_ACCOUNT,
            "data": {"object": {**obj, "object": "invoice"}}}


def openmeter_event(kind, om_invoice):
    return {"id": "om-event-" + uuid4().hex, "type": kind, "timestamp": om_invoice["updatedAt"],
            "data": om_invoice}


def deliver(ctx, source, event):
    body = json.dumps(event, separators=(",", ":")).encode()
    ts = str(int(time.time()))
    headers = {"Content-Type": "application/json"}
    if source == "stripe":
        signature = hmac.new(ctx["settlement_secret"].encode(), ts.encode() + b"." + body, hashlib.sha256)
        headers["Stripe-Signature"] = f"t={ts},v1={signature.hexdigest()}"
        path = "stripe/sandbox"
    else:
        key = base64.b64decode(ctx["om_secret"].removeprefix("whsec_"), validate=True)
        signature = hmac.new(key, f"{event['id']}.{ts}.".encode() + body, hashlib.sha256).digest()
        headers.update({"webhook-id": event["id"], "webhook-timestamp": ts,
                        "webhook-signature": "v1," + base64.b64encode(signature).decode()})
        path = "openmeter"
    request(PRODUCER + path, raw=body, headers=headers)


# --- worker metrics -------------------------------------------------------------------------------------

def counter(name, **labels):
    """The sum of every series of `name` whose labels include `labels`."""
    with urlopen(WORKER_METRICS, timeout=10) as response:
        text = response.read().decode()
    total = 0.0
    for line in text.splitlines():
        if not line.startswith(name + "{") and not line.startswith(name + " "):
            continue
        found = dict(re.findall(r'(\w+)="([^"]*)"', line.partition("}")[0]))
        if all(found.get(k) == v for k, v in labels.items()):
            total += float(line.rsplit(" ", 1)[-1])
    return total


class Counter:
    """A counter snapshot; `wait()` blocks until the worker moves it past the snapshot."""

    def __init__(self, name, **labels):
        self.name, self.labels = name, labels
        # The worker may have just restarted; wait for its metrics listener rather than fail.
        self.before = until_reachable(lambda: counter(name, **labels), 60, "settlement worker metrics")

    def wait(self, timeout=90, by=1):
        return eventually(lambda: counter(self.name, **self.labels) >= self.before + by, timeout,
                          f"{self.name}{self.labels} to increase by {by}")


def processed(source, handler):
    return Counter("settlement_events_processed_total", source=source, handler=handler, outcome="ok")


def duplicate(source):
    return Counter("settlement_duplicates_dropped_total", source=source)


def dead_lettered(source, reason):
    return Counter("settlement_dead_lettered_total", source=source, reason=reason)


# --- the invoice lifecycle up to payment ---------------------------------------------------------------

def issue(ctx, customer_id, cents, expect_grant):
    """Load a usage invoice and let the worker drive it through draft.sync and issuing.sync. Answers
    (OpenMeter invoice id, Stripe invoice id) with the invoice awaiting payment."""
    invoice_id = "usage-" + uuid4().hex
    load_invoice(invoice_id, customer_id, cents)
    step = processed("openmeter", "draft_sync")
    deliver(ctx, "openmeter", openmeter_event("invoice.created", invoice(invoice_id)))
    step.wait()
    drafted = invoice(invoice_id)
    stripe_id = drafted["externalIds"]["invoicing"]
    frozen = stripe_invoice(ctx, stripe_id)
    if (drafted["statusDetails"]["extendedStatus"], frozen["status"]) != ("issuing.sync", "draft"):
        raise AssertionError(f"Draft sync left {drafted['statusDetails']} and Stripe {frozen['status']}")
    if frozen.get("metadata", {}).get("m4_grant_id") != expect_grant:
        raise AssertionError(f"Stripe draft froze m4_grant_id {frozen.get('metadata')}, expected {expect_grant}")
    step = processed("openmeter", "issuing_sync")
    deliver(ctx, "openmeter", openmeter_event("invoice.updated", drafted))
    step.wait()
    issued = invoice(invoice_id)
    if issued["statusDetails"]["extendedStatus"] != "payment_processing.pending":
        raise AssertionError(f"Issuing sync left {issued['statusDetails']}")
    if stripe_invoice(ctx, stripe_id)["status"] != "open":
        raise AssertionError("Issuing sync did not finalize the Stripe invoice")
    return invoice_id, stripe_id
