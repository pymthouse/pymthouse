"""Fault-injecting HTTP proxy in front of M4's private admin listener.

Builder and the settlement worker reach M4 through 127.0.0.1:8082 instead of :8081, so a stage can make
the listener unreachable for them (or lose one answer) while the fixture keeps reading M4 directly.

Control API on 127.0.0.1:8083:
  PUT    /faults  {"rules": [{"method": "POST", "path": "<regex>", "action": "refuse"|"drop_response",
                              "times": 1}]}   (omit method/path to match everything, times to never expire)
  DELETE /faults  forward everything again
  GET    /log     every proxied request: method, path, operation_ref, action and M4's status

"refuse" closes the connection without forwarding (the listener is unreachable). "drop_response"
forwards the request, lets M4 apply it, then closes the connection without answering (a lost response).
"""
import http.client
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread
from urllib.request import Request, urlopen

UPSTREAM = ("127.0.0.1", 8081)
LISTEN = ("127.0.0.1", 8082)
CONTROL = ("127.0.0.1", 8083)
CONTROL_URL = "http://127.0.0.1:8083"
HOP_BY_HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade",
              "proxy-authorization", "proxy-authenticate", "host"}


class Faults:
    lock = Lock()
    rules = []
    log = []

    @classmethod
    def decide(cls, method, path):
        with cls.lock:
            for rule in cls.rules:
                if rule.get("method", method) != method or not re.search(rule.get("path", ""), path):
                    continue
                if rule.get("times") is not None:
                    if rule["times"] <= 0:
                        continue
                    rule["times"] -= 1
                return rule["action"]
        return "forward"

    @classmethod
    def record(cls, entry):
        with cls.lock:
            cls.log.append(entry)


class Proxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *_):
        pass

    def relay(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
        try:
            ref = json.loads(body).get("operation_ref") if body else None
        except (ValueError, AttributeError):
            ref = None
        action = Faults.decide(self.command, self.path)
        entry = {"method": self.command, "path": self.path, "operation_ref": ref, "action": action}
        if action == "refuse":
            Faults.record({**entry, "status": None})
            self.close_connection = True
            return
        upstream = http.client.HTTPConnection(*UPSTREAM, timeout=30)
        try:
            headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
            upstream.request(self.command, self.path, body=body or None, headers=headers)
            response = upstream.getresponse()
            answer = response.read()
        finally:
            upstream.close()
        Faults.record({**entry, "status": response.status})
        if action == "drop_response":
            self.close_connection = True
            return
        self.send_response(response.status)
        for key, value in response.getheaders():
            if key.lower() not in HOP_BY_HOP and key.lower() != "content-length":
                self.send_header(key, value)
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)

    do_GET = do_POST = do_PUT = do_DELETE = relay


class Control(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        rules = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))["rules"]
        with Faults.lock:
            Faults.rules = [dict(rule) for rule in rules]
        self.reply({"rules": rules})

    def do_DELETE(self):
        with Faults.lock:
            Faults.rules = []
        self.reply({"rules": []})

    def do_GET(self):
        with Faults.lock:
            self.reply({"rules": Faults.rules, "log": Faults.log})


# --- client used by the fixture stages ---------------------------------------------------------------

def _control(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    request = Request(CONTROL_URL + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def inject(*rules):
    _control("PUT", "/faults", {"rules": list(rules)})


def restore():
    _control("DELETE", "/faults")


def requests_log():
    return _control("GET", "/log")["log"]


def refuse_all():
    inject({"action": "refuse"})


if __name__ == "__main__":
    Thread(target=ThreadingHTTPServer(CONTROL, Control).serve_forever, daemon=True).start()
    ThreadingHTTPServer(LISTEN, Proxy).serve_forever()
