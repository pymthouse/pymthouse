"""The run's ordered stages. Each composes in-network fixture actions (fixtures/flow.py) with the host
actions an operator would take: binding the app's tenant, stopping services, releasing a receipt."""
import json

import credentials
from stack import HERE


def seed(stack, ctx):
    ctx.merge(stack.fixture("seed"))
    # The signer needs the chain's controller and the Builder and worker the admin token M4 issued.
    credentials.service_env(ctx.path.parent, ctx)
    stack.compose("run", "--rm", "--no-deps", "-T", "signer-wallet")
    stack.compose("up", "-d", "signer", "builder", "worker")
    stack.wait_for_table("clearinghouse_prepaid_receipts")
    insert_app(stack, ctx)
    cut_over(stack, ctx, lambda: ctx.merge(stack.fixture("register-route")))


def insert_app(stack, ctx):
    """The Builder rows an app owner would have created in the dashboard (seed.sql)."""
    stack.sql(script=(HERE / "seed.sql").read_text(), owner=ctx["owner"], client=ctx["client"],
              m2m_client=ctx["m2m_client"], m2m_hash=ctx["m2m_hash"], app=ctx["app"],
              account=ctx["account"], end_user=ctx["end_user"])


def cut_over(stack, ctx, register_routes):
    """Cut the app over in the documented order: bind the sandbox plane, register routes, then switch
    authority."""
    stack.builder_script("clearinghouse-bind-app-tenant.ts", "--app", ctx["app"],
                         "--sandbox-tenant", ctx["tenant"], "--apply")
    register_routes()
    stack.builder_script("clearinghouse-bind-app-tenant.ts", "--app", ctx["app"], "--authority", "m4", "--apply")
    # The sandbox tenant is the app owner's (docs/adr-owner-tenants.md); the live plane stays unbound.
    binding = stack.sql("SELECT a.balance_authority, "
                        "(SELECT string_agg(t.livemode || ':' || t.tenant_id, ',') FROM owner_clearinghouse_tenants t "
                        "WHERE t.owner_id = a.owner_id) "
                        f"FROM developer_apps a WHERE a.id = '{ctx['app']}'")
    if binding != f"m4|false:{ctx['tenant']}":
        raise AssertionError(f"App binding is {binding}")


def prepaid_without_workers(stack, ctx):
    """The prepaid bridge is pymthouse and M4 alone: run it with the settlement worker and the signer
    stopped, and with no work engine (delivery-worker) running."""
    idle = ("worker", "signer")
    stack.stop(*idle)
    running = stack.running()
    if running & {*idle, "delivery-worker"}:
        raise AssertionError(f"Expected no worker, signer or work engine to be running: {sorted(running)}")
    stack.fixture("prepaid")
    stack.start(*idle)


def replaced_allocation(stack, ctx):
    ctx.merge(stack.fixture("replaced-allocation"))
    for receipt in ctx["replaced"]["release"]:
        stack.builder_script("clearinghouse-release-receipt.ts", "--receipt", receipt, "--operator",
                             "e2e-operator", "--reason", "route re-registered to the new allocation", "--apply")
    stack.fixture("replaced-allocation-released")


def delivery_credit(stack, ctx):
    stack.compose("run", "--rm", "--no-deps", "-T", "delivery-worker")


def fixture_stage(action):
    def stage(stack, ctx):
        ctx.merge(stack.fixture(action))
    stage.__name__ = action
    return stage


STAGES = [
    ("seed", seed),
    ("prepaid (no worker, signer or work engine)", prepaid_without_workers),
    ("usage", fixture_stage("usage")),
    ("invoice", fixture_stage("invoice")),
    ("owner top-up", fixture_stage("owner-top-up")),
    ("crossover into pymthouse", fixture_stage("prepaid-crossover")),
    ("crossover into settlement", fixture_stage("invoice-crossover")),
    ("M4 unreachable during the prepaid webhook", fixture_stage("m4-unreachable")),
    ("lost answer and failed second leg", fixture_stage("split-legs")),
    ("allocation replaced after route registration", replaced_allocation),
    ("refill while M4 is unreachable", fixture_stage("refill-outage")),
]
DELIVERY_STAGE = ("failed execution and failed delivery credit (ELI-311)", delivery_credit)


def run_all(stack, ctx, with_delivery_credit):
    stages = STAGES + ([DELIVERY_STAGE] if with_delivery_credit else [])
    for name, stage in stages:
        print(f"== {name}", flush=True)
        stage(stack, ctx)
    print(json.dumps({"stages": [name for name, _ in stages], "result": "passed"}), flush=True)
