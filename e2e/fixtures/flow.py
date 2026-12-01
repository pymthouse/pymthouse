"""Entry point for one in-network fixture action: `python /fixture/flow.py <action>`.

Reads the run context from /run/e2e/context.json. An optional second argument is a JSON object of keyword
arguments for the action. Progress goes to stderr; stdout carries only the action's JSON result, which the
runner merges back into the context.
"""
import json
import sys
from pathlib import Path

import dev
import invoice
import prepaid
import seed
from usage import exercise_usage

ACTIONS = {
    "seed": seed.seed,
    "register-route": seed.register_route,
    "prepaid": prepaid.main,
    "usage": exercise_usage,
    "invoice": invoice.paid_invoice,
    "m4-unreachable": prepaid.m4_unreachable,
    "split-legs": prepaid.split_legs,
    "replaced-allocation": prepaid.replaced_allocation,
    "replaced-allocation-released": prepaid.replaced_allocation_released,
    "owner-top-up": prepaid.owner_top_up,
    "prepaid-crossover": prepaid.prepaid_crossover,
    "invoice-crossover": invoice.invoice_crossover,
    "refill-outage": invoice.refill_outage,
    **dev.ACTIONS,
}


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3) or sys.argv[1] not in ACTIONS:
        raise SystemExit("Unknown fixture action; expected one of " + ", ".join(ACTIONS))
    context = json.loads(Path("/run/e2e/context.json").read_text())
    params = json.loads(sys.argv[2]) if len(sys.argv) == 3 else {}
    print(json.dumps(ACTIONS[sys.argv[1]](context, **params) or {}))
