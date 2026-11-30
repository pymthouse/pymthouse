"""Use a real local signer, then simulate its USD ticket event at the accounting boundary."""
from decimal import Decimal
import json
import re
import secrets
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen
from uuid import uuid4

from kafka import KafkaProducer

from flow import PUBLIC, api, balances, bearer

TOPIC = "livepeer-signing"
CHARGE = Decimal("2")


def local_rpc(method, params):
    result = api("http://batteries:8545", {"jsonrpc": "2.0", "id": 1, "method": method,
                 "params": params}, {"Host": "localhost"})
    if "error" in result:
        raise RuntimeError(f"Local Geth rejected {method}: {result['error'].get('message')}")
    return result["result"]


def verify_signer():
    deadline = time.monotonic() + 90
    while True:
        try:
            proof = api("http://batteries:8937/sign-orchestrator-info", {})
            break
        except HTTPError:
            raise
        except URLError as error:
            if time.monotonic() >= deadline:
                raise RuntimeError("Local go-livepeer signer did not start on port 8937") from error
            time.sleep(1)
    address, signature = proof["address"], proof["signature"]
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", address) or not re.fullmatch(r"0x[0-9a-fA-F]{130}", signature):
        raise AssertionError("Signer did not return an Ethereum address and signature")
    # The broadcaster hashes its checksummed address, then the wallet signs
    # that 32-byte value as an EIP-191 personal message.
    # Recover the signer with the local devnet's ecrecover precompile.
    address_hash = local_rpc("web3_sha3", ["0x" + address.encode("ascii").hex()])
    message = b"\x19Ethereum Signed Message:\n32" + bytes.fromhex(address_hash[2:])
    digest = local_rpc("web3_sha3", ["0x" + message.hex()])
    sig = bytes.fromhex(signature[2:])
    v = sig[-1]
    if v not in (27, 28):
        raise AssertionError("Signer returned an invalid recovery identifier")
    payload = digest + v.to_bytes(32).hex() + sig[:64].hex()
    recovered = local_rpc("eth_call", [{"to": "0x" + "0" * 39 + "1", "data": payload}, "latest"])
    if len(recovered) != 66 or recovered[-40:].lower() != address[2:].lower():
        raise AssertionError("Local Geth could not verify go-livepeer's signature")
    return address


def authorize(ctx, state):
    deadline = time.monotonic() + 60
    while True:
        decision = api("http://batteries:8080/v1/signer/authorize",
                       {"headers": {"Authorization": ["Bearer " + ctx["actor_key"]]}, "state": state},
                       {"Livepeer-Clearinghouse-Token": ctx["webhook_token"]})
        if decision.get("status") == 200 and decision.get("auth_id"):
            return decision["auth_id"]
        if decision.get("status") != 503 or time.monotonic() >= deadline:
            raise AssertionError(f"Batteries declined the simulated signer request: {decision.get('reason')}")
        time.sleep(1)


def wait_for_checkpoint(metadata):
    # The broker's send acknowledgement precedes application of the ledger posting.
    # Use the accounting consumer's durable next offset, including for the replay.
    deadline = time.monotonic() + 65
    name = "livepeer_clearinghouse_kafka_checkpoint_next_offset{"
    while time.monotonic() < deadline:
        with urlopen("http://batteries:9094/metrics", timeout=6) as response:
            for line in response.read().decode().splitlines():
                if (line.startswith(name) and f'partition="{metadata.partition}"' in line
                        and f'topic="{metadata.topic}"' in line):
                    if Decimal(line.rsplit(" ", 1)[1]) > metadata.offset:
                        return
        time.sleep(1)
    raise RuntimeError(f"Batteries did not commit partition {metadata.partition} offset {metadata.offset}")


def exercise_usage(ctx):
    payer = verify_signer()
    before = balances(ctx)
    if before[2] < CHARGE:
        raise AssertionError("Fixture needs at least $2 of prepaid allocation credit")
    state = {"StateID": str(uuid4()), "PMSessionID": "0x" + secrets.token_hex(32),
             "OrchestratorAddress": "0x" + secrets.token_hex(20), "App": ctx["actor"],
             "Type": "fixed", "FeeUSD": str(CHARGE), "FeeWei": "1"}
    auth_id = authorize(ctx, state)
    if balances(ctx) != before:
        raise AssertionError("Authorization unexpectedly reserved or spent allocation funds")
    event_id = str(uuid4())
    now = time.time_ns() // 1_000_000
    data = {"session_id": state["StateID"], "session_status": "new", "app": state["App"],
            "pipeline": state["Type"], "request_id": str(uuid4()), "payer_address": payer,
            "orch_address": state["OrchestratorAddress"], "manifest_id": "e2e-" + event_id,
            "pm_session_id": state["PMSessionID"], "previous_time_unix": now - 1000,
            "current_time_unix": now, "billable_secs": 1, "pixels": 0, "sequence_number": 0,
            "num_tickets": 1, "computed_fee": state["FeeWei"], "computed_fee_usd": state["FeeUSD"],
            "auth_id": auth_id}
    # The pinned go-livepeer signer omits FeeUSD on its callback and computed_fee_usd on
    # its event. Submit the documented producer payload explicitly for USD accounting.
    payload = json.dumps({"id": event_id, "type": "create_signed_ticket", "timestamp": str(now),
                          "gateway": "simulated-go-livepeer-fixture", "data": data},
                         separators=(",", ":")).encode()
    producer = KafkaProducer(bootstrap_servers=["batteries:9093"], security_protocol="SASL_SSL",
                             sasl_mechanism="PLAIN", sasl_plain_username="producer",
                             sasl_plain_password=ctx["kafka_password"], ssl_cafile="/run/e2e/ca.crt",
                             client_id="e2e-simulated-ticket", acks=1, retries=0, max_block_ms=20_000)
    try:
        first = producer.send(TOPIC, partition=0, value=payload).get(timeout=20)
        replay = producer.send(TOPIC, partition=0, value=payload).get(timeout=20)
    finally:
        producer.close(timeout=10)
    if replay.partition != first.partition or replay.offset <= first.offset:
        raise AssertionError("Kafka did not append the event and its byte-identical replay")
    wait_for_checkpoint(replay)
    after = balances(ctx)
    expected = (before[0], before[1], before[2] - CHARGE, before[3] + CHARGE)
    if after != expected:
        raise AssertionError(f"Expected exactly one $2 debit {expected}, got {after}")
    usage = api(PUBLIC + "/v1/clearinghouse/usage", headers=bearer(ctx["tenant_token"]))
    applied = [row for row in usage["items"] if row["event_id"] == event_id and row["status"] == "applied"]
    if (len(applied) != 1 or applied[0]["allocation_id"] != ctx["allocation"] or
            applied[0]["payment_session_id"] != auth_id or Decimal(applied[0]["computed_fee_usd"]) != CHARGE):
        raise AssertionError("Tenant usage does not contain the matching $2 applied ticket")
    print(f"Verified local signer signature. Simulated $2 ticket consumed and replayed: actor {after[2]} USD, spent {after[3]} USD.")
