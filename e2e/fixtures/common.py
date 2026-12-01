"""HTTP, money and polling helpers shared by the in-network fixtures."""
from decimal import Decimal
import json
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class HttpStatus(Exception):
    """A non-2xx answer, kept with its status and body so stages can assert on refusals."""

    def __init__(self, method, url, status, body):
        super().__init__(f"{method} {url}: HTTP {status}: {body[:300]}")
        self.status = status
        self.body = body

    def json(self):
        try:
            return json.loads(self.body)
        except ValueError:
            return {}


def request(url, payload=None, headers=None, raw=None, method=None, timeout=45):
    """Send JSON (or raw bytes) and return the decoded JSON answer, {} for an empty body."""
    body = raw
    if body is None and payload is not None:
        body = json.dumps(payload).encode()
    req = Request(url, data=body, method=method,
                  headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urlopen(req, timeout=timeout) as response:
            text = response.read()
    except HTTPError as exc:
        raise HttpStatus(req.get_method(), url, exc.code, exc.read(2000).decode(errors="replace")) from exc
    return json.loads(text) if text.strip() else {}


def bearer(token):
    return {"Authorization": "Bearer " + token}


def usd(money):
    if not money or money.get("currency") != "USD":
        raise AssertionError(f"Expected a USD amount, got {money}")
    return Decimal(money["amount"])


def until_reachable(call, timeout, what):
    """Retry `call` while the service is still starting (connection refused or reset)."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            return call()
        except (URLError, ConnectionError, TimeoutError) as exc:
            if time.monotonic() >= deadline:
                raise RuntimeError(f"{what} did not become reachable within {timeout}s") from exc
            time.sleep(1)


def eventually(probe, timeout, what, interval=0.4):
    """Poll `probe` until it returns a truthy value."""
    deadline = time.monotonic() + timeout
    while True:
        value = probe()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise AssertionError(f"Timed out after {timeout}s waiting for {what}")
        time.sleep(interval)


def say(message):
    """Progress for the operator; stdout is reserved for the action's JSON result."""
    print(message, file=sys.stderr, flush=True)
