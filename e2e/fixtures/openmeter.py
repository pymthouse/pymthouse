"""Local OpenMeter Custom Invoicing fixture for the settlement worker."""

import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from urllib.parse import unquote, urlsplit


class OpenMeter(BaseHTTPRequestHandler):
    invoices = {}
    lock = Lock()

    def reply(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        with self.lock:
            if path == "/healthz":
                self.reply(200, {"ready": True})
            elif path == "/discovery":
                # M4 requires a discovery origin even when the fixture runs no inference workers.
                self.reply(200, [])
            elif path == "/api/v1/billing/invoices":
                self.reply(200, {"items": [], "totalCount": 0})
            elif match := re.fullmatch(r"/api/v1/billing/invoices/([^/]+)", path):
                invoice = self.invoices.get(match[1])
                self.reply(200 if invoice else 404, invoice or {"error": "unknown invoice"})
            elif match := re.fullmatch(r"/api/v1/customers/([^/]+)", path):
                known = any(i["customer"]["id"] == match[1] for i in self.invoices.values())
                self.reply(200 if known else 404, {"id": match[1], "metadata": {"stripe_livemode": "false"}})
            else:
                self.reply(404, {"error": "unsupported OpenMeter endpoint"})

    def do_POST(self):
        path = unquote(urlsplit(self.path).path)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            with self.lock:
                if path == "/_fixture/invoices":
                    invoice_id = body["id"]
                    if invoice_id in self.invoices:
                        self.reply(409, {"error": "invoice exists"})
                        return
                    self.invoices[invoice_id] = body
                    self.reply(201, {"id": invoice_id})
                elif match := re.fullmatch(r"/api/v1/apps/custom-invoicing/([^/]+)/payment/status", path):
                    invoice = self.invoices.get(match[1])
                    if not invoice:
                        self.reply(404, {"error": "unknown invoice"})
                    elif body.get("trigger") != "paid":
                        self.reply(400, {"error": "fixture only implements trigger_paid"})
                    elif invoice["status"] == "paid":
                        self.reply(409, {"message": "payment transition already applied"})
                    else:
                        invoice.update(status="paid", statusDetails={"extendedStatus": "paid"})
                        self.reply(200, {})
                else:
                    self.reply(404, {"error": "unsupported OpenMeter endpoint"})
        except (ValueError, KeyError, TypeError):
            self.reply(400, {"error": "invalid fixture request"})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8888), OpenMeter).serve_forever()
