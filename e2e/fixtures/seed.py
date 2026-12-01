"""Seed M4 the way an operator onboards a tenant, then register the end user's route through pymthouse."""
import time

from common import request, say
from m4 import M4Admin
from pymthouse import Builder

# The devnet mines its own genesis. Its controller is the emitter of the SetContractInfo log.
SET_CONTRACT_INFO = "0xf9a6cf519167d81bc5cb3d26c60c0c9a19704aa908c148e82a861b570f4cd2d7"


def discover_controller(m4):
    deadline = time.monotonic() + 100
    while time.monotonic() < deadline:
        try:
            logs = request("http://batteries:8545", {"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs",
                           "params": [{"fromBlock": "0x0", "toBlock": "latest", "topics": [SET_CONTRACT_INFO]}]},
                           {"Host": "localhost"}).get("result")
            if logs:
                m4.list_tenants()
                return logs[0]["address"]
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("Timed out waiting for the local Geth controller and the M4 private API")


def seed(ctx):
    m4 = M4Admin(ctx["admin"])
    controller = discover_controller(m4)
    tenant = m4.onboard("E2E tenant", 5, "onboard")
    allocation = m4.allot(ctx["actor"], 1, "allot")
    say(f"Onboarded M4 tenant {tenant['tenant_id']} with $5 and allotted $1 to {ctx['actor']}.")
    return {"tenant": tenant["tenant_id"], "controller": controller,
            "allocation": allocation["allocation_id"], "actor_key": allocation["allocation_api_key"]}


def register_route(ctx):
    answer = Builder(ctx).register_route(ctx["end_user"], ctx["actor"], ctx["allocation"])
    # The Builder has no OpenMeter client here, so it cannot stamp m4_grant_id on the payer's
    # customer; the invoice stages load that binding into the OpenMeter fixture instead.
    if answer.get("openmeter_grant_metadata") != "skipped":
        raise AssertionError(f"Unexpected OpenMeter stamp result: {answer}")
    say("Registered the end user's sandbox route through the app's M2M credential; M4 confirmed it.")
    return {}
