"""Drive the public payment surfaces from inside the isolated Compose network."""
from decimal import Decimal
import hashlib
import hmac
import json
import secrets
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

PUBLIC = "http://m4:8080"
ACTORS = PUBLIC + "/v1/clearinghouse/actors/"


def api(url, payload=None, headers=None, raw=None):
    body = raw if raw is not None else (json.dumps(payload).encode() if payload is not None else None)
    request = Request(url, data=body, headers={"Content-Type": "application/json", **(headers or {})})
    with urlopen(request, timeout=45) as response:
        return json.loads(response.read())


def bearer(token):
    return {"Authorization": "Bearer " + token}


def seed(ctx):
    admin = bearer(ctx["admin"])
    deadline = time.monotonic() + 100
    # The devnet mines its own genesis. Discover its deployed controller from the SetContractInfo log.
    topic = "0xf9a6cf519167d81bc5cb3d26c60c0c9a19704aa908c148e82a861b570f4cd2d7"
    while time.monotonic() < deadline:
        try:
            logs = api("http://batteries:8545", {"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs",
                "params": [{"fromBlock": "0x0", "toBlock": "latest", "topics": [topic]}]},
                {"Host": "localhost"}).get("result")
            if logs:
                controller = logs[0]["address"]
                api(PUBLIC + "/openapi.json")
                break
        except (OSError, ValueError):
            pass
        time.sleep(1)
    else:
        raise RuntimeError("Timed out waiting for the local Geth controller and M4 API")
    tenant = api("http://127.0.0.1:8081/v1/clearinghouse/tenants", {"name": "E2E tenant",
                 "amount": {"amount": "5", "currency": "USD"}, "operation_ref": "onboard"}, admin)
    token = tenant["admin_key"]["token"]
    allocation = api(ACTORS + ctx["actor"] + "/allocation", {
        "amount": {"amount": "1", "currency": "USD"}, "operation_ref": "allot", "label": "E2E user"
    }, bearer(token))
    return {"tenant": tenant["tenant_id"], "tenant_token": token, "controller": controller,
            "allocation": allocation["allocation_id"], "actor_key": allocation["allocation_api_key"]}


def balances(ctx):
    headers = bearer(ctx["tenant_token"])
    grant = api(PUBLIC + "/v1/clearinghouse/grant", headers=headers)
    allocation = api(ACTORS + ctx["actor"] + "/allocation", headers=headers)
    if allocation["allocation_id"] != ctx["allocation"]:
        raise AssertionError("Wrong actor allocation")
    def usd(money):
        assert money["currency"] == "USD"
        return Decimal(money["amount"])
    return (usd(grant["total"]), usd(grant["unallocated"]),
            usd(allocation["allowance"]["available"]), usd(allocation["allowance"]["spent"]))


def prepaid(ctx):
    before = balances(ctx)
    assert before == (5, 4, 1, 0), before
    url = "http://127.0.0.1:3001/webhooks/stripe/sandbox"
    meta = {"pymthouse_topup": "1", "pymthouse_credit_authority": "m4", "amount_usd_micros": "20000000",
            "client_id": ctx["client"], "external_user_id": ctx["end_user"], "m4_end_user_id": ctx["end_user"],
            "m4_grant_id": ctx["tenant"], "m4_actor_id": ctx["actor"], "m4_allocation_id": ctx["allocation"]}
    pi = "pi_" + secrets.token_hex(10)
    def make_event(kind, obj):
        return json.dumps({"id": "evt_" + secrets.token_hex(8), "type": kind, "livemode": False,
                           "account": ctx["account"], "data": {"object": obj}}).encode()
    checkout = make_event("checkout.session.completed", {"id": "cs_e2e", "mode": "payment", "payment_status": "paid",
        "payment_intent": pi, "amount_total": 2000, "currency": "usd", "metadata": meta})
    intent = make_event("payment_intent.succeeded", {"id": pi, "status": "succeeded", "amount_received": 2000,
        "currency": "usd", "application_fee_amount": 75, "metadata": meta})
    deadline = time.monotonic() + 120
    for event in (checkout, intent, checkout, intent):
        while True:
            timestamp = str(int(time.time()))
            sig = hmac.new(ctx["stripe_secret"].encode(), timestamp.encode() + b"." + event, hashlib.sha256).hexdigest()
            try:
                result = api(url, raw=event, headers={"Stripe-Signature": f"t={timestamp},v1={sig}"})
                break
            except HTTPError as exc:
                # A handler failure is evidence the integration is broken; don't mask it as a startup delay.
                raise RuntimeError(f"Builder returned HTTP {exc.code}: {exc.read(240).decode()}") from exc
            except URLError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(1)
        if not result.get("credited"):
            raise AssertionError(f"Builder did not confirm payment: {result}")
        actual = balances(ctx)
        assert actual == (25, 4, 21, 0), actual
    print("Prepaid $20 gross and both webhook replays: grant $25, unallocated $4, actor $21.")


if __name__ == "__main__":
    context = json.loads(Path("/run/e2e/context.json").read_text())
    action = sys.argv[1]
    if action == "seed":
        print(json.dumps(seed(context)))
    elif action == "prepaid":
        prepaid(context)
    elif action == "usage":
        from usage import exercise_usage
        exercise_usage(context)
    elif action == "invoice":
        from invoice import exercise_invoice
        exercise_invoice(context)
    else:
        raise SystemExit("Unknown fixture")
