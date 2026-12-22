"""The worker as a gateway: the image's settings and catalog, the callers the engine admits, and the
Qwen profiles on V1 (the gateway's routes) and V2 (the engine's, under the prefix)."""

import contextlib
import json
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from inference_gateway.adapters.runner_metadata import PROFILES
from livepeer_builder import ActorContext, EngineSettings, NotAuthenticated
from livepeer_builder.testing import FakeEngine, Reply, runner

from pymthouse_engine.gateway import gateway_app
from pymthouse_engine.qwen_profiles import add_qwen_profiles

MODEL = "Qwen4-35B-A3B"
V1_APP = "blueclaw/chat/qwen4-35b-a3b"
V2_APP = "blueclaw/chat/qwen4-35b-a3b-tokens"
CHAT = "/v1/chat/completions"
GATEWAY = Path(__file__).parents[2] / "gateway"
PAYER = ActorContext(
    actor_id="user_1",
    tenant_id="owner-tenant",
    permissions=frozenset({"discover", "jobs.run", "jobs.read"}),
    attributes={"client_id": "app_1", "external_user_id": "user_1"},
)
pytestmark = pytest.mark.anyio  # the plugin ships with anyio, which the gateway installs


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


ANSWER = json.dumps({"id": "c", "choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 3}})


def image_env() -> dict[str, str]:
    """The GATEWAY_* settings the image sets, with the catalog it ships."""
    settings = {}
    for line in (GATEWAY / "Dockerfile").read_text().splitlines():
        name, _, value = line.strip().removeprefix("ENV ").removesuffix("\\").strip().partition("=")
        if name.startswith("GATEWAY_"):
            settings[name] = value
    assert settings.pop("GATEWAY_CATALOG_FILE").endswith("/catalog.json")
    return {**settings, "GATEWAY_CATALOG_FILE": str(GATEWAY / "catalog.json")}


class RouterTokens:
    async def authenticate(self, request):
        if request.header("authorization") != "Bearer router-token":
            raise NotAuthenticated("unknown token")
        return PAYER

    def challenge(self):
        return 'Bearer realm="pymthouse"'


def metadata() -> str:
    """What the V1 orchestrator's runner publishes (deploy/builder/orchestrator-v1)."""
    record = {
        "inference_contract": 1,
        "model_name": MODEL,
        "runtime": {"name": "vllm", "image": "vllm/vllm-openai@sha256:" + "b" * 64},
        "deployment_revision": "sha256:" + "a" * 64,
        "endpoints": {name: PROFILES[name] for name in ("chat_completions", "responses", "messages")},
        "limits": {"context_tokens": 4096},
        "admission": "candidate",
    }
    return json.dumps(record, separators=(",", ":"))


V2_ROUTES = ("GATEWAY_ENGINE_ROUTES_PREFIX", "GATEWAY_ENGINE_ROUTES_FALLBACK")


@contextlib.asynccontextmanager
async def worker():
    """The worker's V1 side over a fake engine. The engine's own HTTP app needs a real engine, so V2's
    routes are left out here; the gateway's tests serve them (its tests/test_engine_routes.py)."""
    engine = FakeEngine(
        streaming=True,
        runners=[runner(V1_APP, metadata=metadata(), orchestrator_url="https://orch", capacity_available=4)],
        replies={(V1_APP, CHAT): Reply(content_type="application/json", chunks=(ANSWER.encode(),))},
    )
    engine.authenticator = RouterTokens()
    built = []

    async def build(options, *, supply, engine_settings):
        built.append((options, supply, engine_settings))
        return engine

    async with contextlib.AsyncExitStack() as stack:
        settings = EngineSettings(openai_models={MODEL: V2_APP})
        env = {name: value for name, value in image_env().items() if name not in V2_ROUTES}
        app = gateway_app(settings, env, stack, build=build)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://router") as client:
                yield client, engine, built


async def test_the_image_builds_one_per_actor_engine_for_both_generations_of_routes():
    async with worker() as (_, _, built):
        ((options, supply, engine_settings),) = built
    # V1 is the catalog's app on stock orchestrators; every caller pays for themselves.
    assert [(r.name, r.app, r.mode, r.runner_version) for r in options.routes] == [(MODEL, V1_APP, "native", "v1")]
    assert options.allocation == "per_actor"
    # V2 keeps the engine's own model ids, the profiles included, on the token-priced app.
    assert set(engine_settings.openai_models) == {MODEL, *(f"{MODEL}-{p}" for p in ("low", "high", "xhigh", "off"))}
    assert set(engine_settings.openai_models.values()) == {V2_APP}
    assert supply is None  # no PYMTHOUSE_TOKEN_URL: the engine's own authenticators


@pytest.mark.parametrize(
    ("model", "effort", "thinking"),
    [
        (MODEL, "high", True),
        (f"{MODEL}-low", "low", True),
        (f"{MODEL}-high", "high", True),
        (f"{MODEL}-xhigh", "xhigh", True),
        (f"{MODEL}-off", None, False),
    ],
)
async def test_every_qwen_model_id_runs_on_v1_with_its_profile_and_its_own_payer(model, effort, thinking):
    body = {"model": model, "messages": [{"role": "user", "content": "hi"}]}
    async with worker() as (client, engine, _):
        answered = await client.post(CHAT, json=body, headers={"authorization": "Bearer router-token"})
        assert answered.status_code == 200, answered.text
        assert answered.json()["usage"] == {"prompt_tokens": 7, "completion_tokens": 3}
        ((payer, job),) = engine.jobs.requests
    # The caller's own actor, with the attributes OpenMeter groups a job's events by.
    assert payer is PAYER and job.app == V1_APP
    sent = json.loads(job.raw_body)
    assert sent["model"] == MODEL and sent["messages"] == body["messages"]
    assert sent["chat_template_kwargs"] == {"enable_thinking": thinking}
    assert sent.get("reasoning_effort") == effort


async def test_v1_admits_only_what_the_engine_admits_and_lists_the_catalog():
    async with worker() as (client, engine, _):
        refused = await client.post(CHAT, json={"model": MODEL, "messages": []})
        assert refused.status_code == 401
        assert refused.headers["www-authenticate"] == 'Bearer realm="pymthouse"'
        assert engine.jobs.requests == []
        listed = await client.get("/v1/models", headers={"authorization": "Bearer router-token"})
        assert [m["id"] for m in listed.json()["data"]] == [MODEL]
        assert (await client.get("/healthz")).status_code == 200


async def test_the_image_serves_the_engines_routes_as_v2_with_the_profiles_on_both():
    env = image_env()
    assert (env["GATEWAY_ENGINE_ROUTES_PREFIX"], env["GATEWAY_ENGINE_ROUTES_FALLBACK"]) == ("/v2", "true")
    async with contextlib.AsyncExitStack() as stack:
        app = gateway_app(EngineSettings(openai_models={MODEL: V2_APP}), env, stack)
        (profiles,) = app.user_middleware
        assert profiles.kwargs == {"prefixes": ("", "/v2")}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://router") as client:
            # Mounted, and empty until the engine runs.
            assert (await client.get("/v2/v1/models")).status_code == 503
            assert (await client.get("/v1/served-tenants")).status_code == 503


def test_profiles_apply_under_each_prefix_the_app_serves():
    app = FastAPI()
    add_qwen_profiles(app, {MODEL, "other"}, ("", "/v2"))

    @app.post("/v1/chat/completions")
    @app.post("/v2/v1/chat/completions")
    @app.post("/v2/v1/completions")
    @app.post("/v3/v1/chat/completions")
    async def echo(request: Request):
        return await request.json()

    with TestClient(app) as client:
        body = {"model": f"{MODEL}-off", "messages": []}
        for served in ("/v1/chat/completions", "/v2/v1/chat/completions"):
            routed = client.post(served, json=body).json()
            assert routed["model"] == MODEL and routed["chat_template_kwargs"] == {"enable_thinking": False}
        # A text completion takes the model id's runner and no chat template.
        assert client.post("/v2/v1/completions", json=body).json() == {"model": MODEL, "messages": []}
        assert client.post("/v3/v1/chat/completions", json=body).json() == body

    plain = FastAPI()
    add_qwen_profiles(plain, {"other"}, ("",))
    assert plain.user_middleware == []
