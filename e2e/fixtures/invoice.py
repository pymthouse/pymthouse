"""Exercise a USD 7 sandbox usage invoice through the verified settlement webhooks."""

import base64
import hashlib
import hmac
import json
import re
import time
from decimal import Decimal
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from uuid import uuid4


def request(url, data=None, headers=None):
    req = Request(url, data=data, headers=headers or {})
    try:
        with urlopen(req, timeout=12) as response:
            return response.read()
    except HTTPError as exc:
        raise RuntimeError(f"{req.get_method()} {url}: HTTP {exc.code}") from exc


def as_json(value):
    return json.dumps(value, separators=(",", ":")).encode()


def stripe_form(path, fields, ctx, account, key):
    body = request("http://stripefake:12111/v1/" + path, urlencode(fields).encode(), {
        "Content-Type": "application/x-www-form-urlencoded",
        "Authorization": "Bearer " + ctx["stripe_key"],
        "Idempotency-Key": key,
        "Stripe-Account": account,
    })
    return json.loads(body)


def paid_invoice(ctx, suffix):
    invoice_id = "usage-" + suffix
    account = "acct_e2e_invoice"
    customer = stripe_form("customers", {"metadata[openmeter_customer_id]": ctx["om_customer"]},
                           ctx, account, "customer-" + suffix)
    invoice = stripe_form("invoices", {"customer": customer["id"], "currency": "usd",
                          "metadata[openmeter_invoice_id]": invoice_id}, ctx, account, "invoice-" + suffix)
    stripe_id = invoice["id"]
    stripe_form("invoiceitems", {"customer": customer["id"], "invoice": stripe_id, "amount": 700,
                "currency": "usd", "description": "Local signed-ticket usage"}, ctx, account, "line-" + suffix)
    stripe_form("invoices/" + stripe_id, {"application_fee_amount": 35}, ctx, account, "fee-" + suffix)
    # In manual-delivery mode stripefake opens a draft on first finalize and takes payment on the next.
    for stage in ("open", "pay"):
        invoice = stripe_form(f"invoices/{stripe_id}/finalize", {}, ctx, account, stage + "-" + suffix)
    if (invoice["status"], invoice["amount_paid"], invoice["application_fee_amount"]) != ("paid", 700, 35):
        raise RuntimeError("stripefake did not record the gross USD 7 payment and USD 0.35 fee")
    om_invoice = {
        "id": invoice_id, "currency": "USD", "status": "payment_processing",
        "statusDetails": {"extendedStatus": "payment_processing.pending"},
        "customer": {"id": ctx["om_customer"]}, "totals": {"total": "7.00"},
        "externalIds": {"invoicing": stripe_id},
        "metadata": {"stripe_livemode": "false", "stripe_charge_model": "direct",
                     "stripe_connect_account_id": account, "m4_grant_id": ctx["tenant"]},
    }
    request("http://openmeter:8888/_fixture/invoices", as_json(om_invoice), {"Content-Type": "application/json"})
    stripe_event = {"id": "evt_" + suffix, "type": "invoice.paid", "livemode": False, "account": account,
                    "data": {"object": {**invoice, "object": "invoice"}}}
    om_event = {"id": "om-event-" + suffix, "type": "invoice.updated", "data": om_invoice}
    return stripe_event, om_event


def deliver(ctx, source, event):
    body = as_json(event)
    ts = str(int(time.time()))
    headers = {"Content-Type": "application/json"}
    if source == "stripe":
        signature = hmac.new(ctx["settlement_secret"].encode(), ts.encode() + b"." + body, hashlib.sha256)
        headers["Stripe-Signature"] = f"t={ts},v1={signature.hexdigest()}"
        path = "stripe/sandbox"
    else:
        key = base64.b64decode(ctx["om_secret"].removeprefix("whsec_"), validate=True)
        signed = f"{event['id']}.{ts}.".encode() + body
        signature = hmac.new(key, signed, hashlib.sha256).digest()
        headers.update({"webhook-id": event["id"], "webhook-timestamp": ts,
                        "webhook-signature": "v1," + base64.b64encode(signature).decode()})
        path = "openmeter"
    request("http://producer:8080/webhooks/" + path, body, headers)


def processed(source, duplicate):
    text = request("http://m4:8181/metrics").decode()
    counter = "settlement_duplicates_dropped_total" if duplicate else "settlement_events_processed_total"
    for line in text.splitlines():
        if line.startswith(counter + "{"):
            labels = dict(re.findall(r'(\w+)="([^"]*)"', line.partition("}")[0]))
            if labels.get("source") == source and (duplicate or
               (labels.get("handler") == "payment_status" and labels.get("outcome") == "ok")):
                return int(float(line.rsplit(" ", 1)[-1]))
    return 0


def await_worker(source, duplicate, before, timeout=90):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if processed(source, duplicate) > before:
                return
        except (OSError, URLError):
            pass
        time.sleep(0.4)
    state = "deduplicate" if duplicate else "settle"
    raise RuntimeError(f"settlement worker did not {state} the {source} event within {timeout}s")


def balances(ctx):
    base = "http://m4:8080/v1/clearinghouse"
    headers = {"Authorization": "Bearer " + ctx["tenant_token"]}
    grant = json.loads(request(base + "/grant", headers=headers))
    actor = quote(ctx["actor"], safe="")
    allocation = json.loads(request(f"{base}/actors/{actor}/allocation", headers=headers))
    if grant["tenant_id"] != ctx["tenant"] or allocation["allocation_id"] != ctx["allocation"]:
        raise RuntimeError("M4 returned a different tenant or allocation")
    values = [grant["total"], grant["unallocated"]] + [allocation["allowance"][k] for k in ("granted", "spent", "available")]
    if not all(value and value["currency"] == "USD" for value in values):
        raise RuntimeError("M4 has no USD balance for the invoice fixture")
    return tuple(Decimal(value["amount"]) for value in values)


def exercise_invoice(ctx):
    before = balances(ctx)
    stripe, meter = paid_invoice(ctx, uuid4().hex)
    for duplicate in (False, True):
        for source, event in (("stripe", stripe), ("openmeter", meter)):
            counter = processed(source, duplicate)
            deliver(ctx, source, event)
            await_worker(source, duplicate, counter)
            after = balances(ctx)
            if after != (before[0] + 7, before[1] + 7, *before[2:]):
                raise AssertionError(f"{source} invoice balances: {before} -> {after}")
    print("PASS paid invoice added USD 7 to the grant, preserved the allocation, and replayed once per source")
