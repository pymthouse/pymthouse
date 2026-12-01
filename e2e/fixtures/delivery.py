"""Exercise delivery credit in an embedded work engine against the local M4 clearinghouse."""
import asyncio
from contextlib import asynccontextmanager
from decimal import Decimal
import json
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

from kafka import KafkaProducer
from livepeer_builder import ActorContext, AllotRequest, BuilderEngine, DeliveryMark, EngineSettings, EngineSupply
from livepeer_builder import JobFailed, JobRequest, Money, generate_secret_key
from livepeer_builder.contracts import RunnerReply
from livepeer_builder.errors import OperationExists, RunnerCallError
from livepeer_builder.testing import runner, serve

from common import bearer, request as api
from m4 import PUBLIC, balances
from usage import TOPIC, authorize, wait_for_checkpoint

APP = "e2e/delivery"


class PaidRunner:
    """Only the runner and ticket producer are simulated. Batteries authorizes the engine-issued key."""
    def __init__(self, ctx):
        self.ctx = ctx
        self.tickets = {}

    async def call(self, runner, request, credential, on_signed=None):
        assert credential and on_signed
        ref = request.operation_ref
        assert ref not in self.tickets, "Repeated public job operation dispatched a second signed attempt"
        amount = request.payload["amount"]
        state = {"StateID": str(uuid4()), "PMSessionID": "0x" + secrets.token_hex(32),
                 "OrchestratorAddress": "0x" + secrets.token_hex(20), "App": APP,
                 "Type": "fixed", "FeeUSD": amount, "FeeWei": "1"}
        session = await asyncio.to_thread(authorize, {**self.ctx, "actor_key": credential}, state)
        manifest = str(uuid4())
        await on_signed(manifest)
        now = time.time_ns() // 1_000_000
        event = {"id": str(uuid4()), "type": "create_signed_ticket", "timestamp": str(now),
                 "gateway": "simulated-delivery-fixture", "data": {
                     "session_id": state["StateID"], "app": APP, "pipeline": "fixed", "request_id": ref,
                     "orch_address": state["OrchestratorAddress"], "manifest_id": manifest,
                     "pm_session_id": state["PMSessionID"], "current_time_unix": now,
                     "previous_time_unix": now - 1000, "billable_secs": 1, "pixels": 0,
                     "sequence_number": 0, "num_tickets": 1, "computed_fee": "1",
                     "computed_fee_usd": amount, "auth_id": session}}
        self.tickets[ref] = json.dumps(event, separators=(",", ":")).encode()
        if request.payload["runner_failed"]:
            raise RunnerCallError("http", "fixture runner execution failed", status_code=500,
                                  payment_sent=True, manifest_ids=(manifest,))
        return RunnerReply(status_code=200, content=b"done", content_type="text/plain",
                           data=None, manifest_ids=(manifest,), payment_sent=True)


@asynccontextmanager
async def embedded_worker(settings, transport):
    discovery, client = serve((runner(app=APP),))
    try:
        engine = await BuilderEngine.create(settings, supply=EngineSupply(transport=transport),
                                            decorate=discovery)
        async with engine:
            yield engine
    finally:
        await client.aclose()


async def account(producer, ticket, *replays):
    def send():
        metadata = producer.send(TOPIC, partition=0, value=ticket).get(timeout=20)
        for replay in replays:
            following = producer.send(TOPIC, partition=0, value=replay).get(timeout=20)
            assert following.offset > metadata.offset
            metadata = following
        wait_for_checkpoint(metadata)
    await asyncio.to_thread(send)


async def expect_balances(ctx, expected):
    deadline = time.monotonic() + 18
    while True:
        observed = await asyncio.to_thread(balances, ctx)
        if observed == expected:
            return
        if time.monotonic() >= deadline:
            raise AssertionError(f"Expected (grant total, unallocated, actor available, spent) {expected}, "
                                 f"observed {observed}")
        await asyncio.sleep(0.25)


async def expect_cost(engine, actor, job, fee, cost_class, *, billable=None):
    deadline = time.monotonic() + 12
    while True:
        cost = await engine.costs.for_job(actor, job.id)
        if (cost.fees.fee_usd == Decimal(fee) and cost.fees.row_count == 1
                and (billable is None or cost.billable.fee_usd == Decimal(billable))):
            assert [a.cost_class for a in cost.attempts] == [cost_class]
            return
        if time.monotonic() >= deadline:
            raise AssertionError(f"Job {job.id} should have gross USD {fee} and billable USD {billable}, "
                                 f"observed gross {cost.fees.fee_usd}, billable {cost.billable.fee_usd}")
        await asyncio.sleep(0.2)


async def expect_same_job(engine, actor, request, original):
    try:
        await engine.jobs.run(actor, request)
    except OperationExists as duplicate:
        assert duplicate.job.id == original.id
    else:
        raise AssertionError("Replayed operation did not return the original job reference")


async def run_policy(parent, directory, producer, *, application):
    nonce = uuid4().hex
    tenant = api("http://127.0.0.1:8081/v1/clearinghouse/tenants", {
        "name": "Embedded delivery fixture", "amount": {"amount": "15", "currency": "USD"},
        "operation_ref": "delivery-" + nonce}, bearer(parent["admin"]))
    ctx = {**parent, "tenant": tenant["tenant_id"], "tenant_token": tenant["admin_key"]["token"],
           "actor": "customer-" + nonce}
    actor = ActorContext(actor_id=ctx["actor"], tenant_id=ctx["tenant"],
                         permissions=frozenset({"jobs.run", "jobs.read", "costs.read"}))
    operator = ActorContext(actor_id="worker-owner", tenant_id=ctx["tenant"], credential_kind="tenant_admin")
    options = {"delivery_confirmation": "application"} if application else {}
    settings = EngineSettings.model_validate({
        "role": "work", "database_url": f"sqlite+aiosqlite:///{directory}/{nonce}.db",
        "secret_key": generate_secret_key(), "clearinghouse_url": PUBLIC,
        "clearinghouse_token": ctx["tenant_token"], "clearinghouse_tenant_id": ctx["tenant"],
        "signer_url": "http://batteries:8937", "delivery_credit_back": True,
        "delivery_timeout_s": 120 if application else 2, "cost_sync_interval_s": 0.4, **options})
    transport = PaidRunner(ctx)
    failed_request = JobRequest(app=APP, operation_ref="failure-" + nonce, max_attempts=1,
                                payload={"runner_failed": not application, "amount": "2"})
    ok_request = JobRequest(app=APP, operation_ref="delivery-" + nonce, max_attempts=1,
                            payload={"runner_failed": False, "amount": "1"})
    failed_class = "delivered" if application else "failed_after_payment"
    async with embedded_worker(settings, transport) as engine:
        allocation = await engine.payments.allot(operator, AllotRequest(
            tenant_id=ctx["tenant"], actor_id=actor.actor_id, amount=Money(amount=Decimal(8), currency="USD"),
            operation_ref="allot-" + nonce))
        ctx["allocation"] = allocation.allocation_id
        await expect_balances(ctx, (15, 7, 8, 0))
        if application:
            # The runner succeeded. The application subsequently fails to deliver the result.
            failed = (await engine.jobs.run(actor, failed_request)).job
        else:
            try:
                await engine.jobs.run(actor, failed_request)
            except JobFailed as error:
                failed = error.job
                assert failed.state == "failed" and failed.attempts[-1].status_code == 500
            else:
                raise AssertionError("Expected the paid runner's HTTP 500 to fail the job")
        assert failed.attempts[-1].payment_sent
        # Delay accounting until the job has finished, then replay the identical ticket bytes.
        failed_ticket = transport.tickets[failed_request.operation_ref]
        await account(producer, failed_ticket, failed_ticket)
        if application:
            await expect_balances(ctx, (15, 7, 6, 2))
            await expect_cost(engine, actor, failed, "2", "delivered")
            for _ in range(2):
                await engine.delivery.mark(operator, failed.id, DeliveryMark(outcome="failed"))
        # No further job, signer request, or manual reconciliation can trigger this refund.
        await expect_balances(ctx, (15, 5, 8, 2))
        await expect_cost(engine, actor, failed, "2", failed_class, billable="0")
        await expect_same_job(engine, actor, failed_request, failed)

        delivered = (await engine.jobs.run(actor, ok_request)).job
        if application:
            await engine.delivery.mark(operator, delivered.id, DeliveryMark(outcome="delivered"))
        good_ticket = transport.tickets[ok_request.operation_ref]
        await account(producer, good_ticket)
        await expect_cost(engine, actor, delivered, "1", "delivered", billable="1")
        await expect_balances(ctx, (15, 5, 7, 3))
        await expect_same_job(engine, actor, ok_request, delivered)

    # Restart the embedded worker over its durable store and replay both producer records.
    async with embedded_worker(settings, transport) as recovered:
        await account(producer, failed_ticket, good_ticket)
        await recovered.costs.sync_once()
        await expect_balances(ctx, (15, 5, 7, 3))
        await expect_cost(recovered, actor, failed, "2", failed_class, billable="0")
        await expect_cost(recovered, actor, delivered, "1", "delivered", billable="1")
        await expect_same_job(recovered, actor, failed_request, failed)
        await expect_same_job(recovered, actor, ok_request, delivered)
        rows = api(PUBLIC + "/v1/clearinghouse/usage", headers=bearer(ctx["tenant_token"]))["items"]
        applied = [row for row in rows if row["status"] == "applied" and row["allocation_id"] == ctx["allocation"]]
        assert sorted(Decimal(row["computed_fee_usd"]) for row in applied) == [1, 2]
        assert len(transport.tickets) == 2
    mode = "application delivery failure" if application else "runner execution failure"
    print(f"Verified {mode} credited $2 once at positive balance. After restart and replay, the failed "
          "job billed $0, the delivered job billed $1, and wholesale spend remained $3.", flush=True)


def main():
    ctx = json.loads(Path("/run/e2e/context.json").read_text())
    producer = KafkaProducer(bootstrap_servers=["batteries:9093"], security_protocol="SASL_SSL",
                             sasl_mechanism="PLAIN", sasl_plain_username="producer",
                             sasl_plain_password=ctx["kafka_password"], ssl_cafile="/run/e2e/ca.crt",
                             client_id="embedded-delivery-fixture", acks=1, retries=0, max_block_ms=20_000)
    try:
        with TemporaryDirectory() as directory:
            for application in (False, True):
                asyncio.run(run_policy(ctx, directory, producer, application=application))
    finally:
        producer.close(timeout=10)


if __name__ == "__main__":
    main()
