"""Local OpenMeter Custom Invoicing fixture for the settlement worker.

It implements the slice of the API settlement drives: customer reads (metadata, including the
`m4_grant_id` binding pymthouse would stamp), invoice reads and the list the reconciliation sweep pages
through, and the Custom Invoicing sync hooks, which advance an invoice
draft.sync -> issuing.sync -> payment_processing.pending -> paid as OpenMeter's state machine does.
Every change stamps `updatedAt`, which the sweep's minimum-age and lookback windows read.

Test controls under /_fixture: load a customer or an invoice, and backdate an invoice's `updatedAt`.
"""
from datetime import datetime, timedelta, timezone
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from urllib.parse import parse_qs, unquote, urlsplit


def stamp(moment):
    return moment.isoformat(timespec="microseconds").replace("+00:00", "Z")


def now():
    return stamp(datetime.now(timezone.utc))


def advance(invoice, status, extended):
    invoice.update(status=status, updatedAt=now())
    invoice["statusDetails"] = {**invoice.get("statusDetails", {}), "extendedStatus": extended}


class OpenMeter(BaseHTTPRequestHandler):
    invoices = {}
    customers = {}
    lock = Lock()

    def log_message(self, *_):
        pass

    def reply(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlsplit(self.path)
        path, query = unquote(url.path), parse_qs(url.query)
        with self.lock:
            if path == "/healthz":
                self.reply(200, {"ready": True})
            elif path == "/discovery":
                # M4 requires a discovery origin even when the fixture runs no inference workers.
                self.reply(200, [])
            elif path == "/api/v1/billing/invoices":
                self.list_invoices(query)
            elif match := re.fullmatch(r"/api/v1/billing/invoices/([^/]+)", path):
                invoice = self.invoices.get(match[1])
                self.reply(200 if invoice else 404, invoice or {"error": "unknown invoice"})
            elif match := re.fullmatch(r"/api/v1/customers/([^/]+)", path):
                customer = self.customers.get(match[1])
                self.reply(200 if customer else 404, customer or {"error": "unknown customer"})
            else:
                self.reply(404, {"error": "unsupported OpenMeter endpoint"})

    def list_invoices(self, query):
        statuses = set(query.get("statuses", []))
        items = [i for i in self.invoices.values() if not statuses or i["status"] in statuses]
        # Newest first by updatedAt: the order the paid-invoice sweep asks for and stops on.
        items.sort(key=lambda i: i["updatedAt"], reverse=query.get("order", ["DESC"])[0].upper() == "DESC")
        size = int(query.get("pageSize", ["100"])[0])
        page = int(query.get("page", ["1"])[0])
        window = items[(page - 1) * size: page * size]
        self.reply(200, {"items": window, "totalCount": len(items), "page": page, "pageSize": size})

    def do_POST(self):
        path = unquote(urlsplit(self.path).path)
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
            body = json.loads(self.rfile.read(length)) if length else {}
            with self.lock:
                self.route_post(path, body)
        except (ValueError, KeyError, TypeError) as exc:
            self.reply(400, {"error": f"invalid fixture request: {exc}"})

    def route_post(self, path, body):
        if path == "/_fixture/customers":
            self.customers[body["id"]] = body
            self.reply(201, {"id": body["id"]})
        elif path == "/_fixture/invoices":
            if body["id"] in self.invoices:
                self.reply(409, {"error": "invoice exists"})
                return
            self.invoices[body["id"]] = {"createdAt": now(), "updatedAt": now(), **body}
            self.reply(201, {"id": body["id"]})
        elif match := re.fullmatch(r"/_fixture/invoices/([^/]+)/backdate", path):
            invoice = self.invoices[match[1]]
            invoice["updatedAt"] = stamp(datetime.now(timezone.utc) - timedelta(seconds=body["seconds"]))
            self.reply(200, invoice)
        elif match := re.fullmatch(r"/api/v1/apps/custom-invoicing/([^/]+)/(draft|issuing)/synchronized", path):
            self.synchronized(self.invoices.get(match[1]), match[2], body)
        elif match := re.fullmatch(r"/api/v1/apps/custom-invoicing/([^/]+)/payment/status", path):
            self.payment_status(self.invoices.get(match[1]), body)
        else:
            self.reply(404, {"error": "unsupported OpenMeter endpoint"})

    def synchronized(self, invoice, hook, body):
        if not invoice:
            self.reply(404, {"error": "unknown invoice"})
        elif invoice["statusDetails"]["extendedStatus"] != hook + ".sync":
            self.reply(409, {"message": f"invoice is not at {hook}.sync"})
        elif hook == "draft":
            sync = body["invoicing"]
            invoice["externalIds"] = {**invoice.get("externalIds", {}), "invoicing": sync["externalId"]}
            mapping = {m["lineId"]: m["externalId"] for m in sync.get("lineExternalIds", [])}
            for line in invoice.get("lines", []):
                line["externalIds"] = {"invoicing": mapping.get(line["id"], "")}
            advance(invoice, "issuing", "issuing.sync")
            self.reply(200, invoice)
        else:
            invoice["number"] = body["invoicing"]["invoiceNumber"]
            invoice["externalIds"] = {**invoice["externalIds"], "payment": body["payment"]["externalId"]}
            advance(invoice, "payment_processing", "payment_processing.pending")
            self.reply(200, invoice)

    def payment_status(self, invoice, body):
        if not invoice:
            self.reply(404, {"error": "unknown invoice"})
        elif body.get("trigger") != "paid":
            self.reply(400, {"error": "fixture only implements trigger_paid"})
        elif invoice["status"] == "paid":
            self.reply(409, {"message": "payment transition already applied"})
        elif invoice["status"] != "payment_processing":
            extended = invoice["statusDetails"]["extendedStatus"]
            self.reply(400, {"message": f"no trigger_paid transition from {extended}"})
        else:
            advance(invoice, "paid", "paid")
            self.reply(200, {})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8888), OpenMeter).serve_forever()
