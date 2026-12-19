"""The platform worker as an inference gateway over the engine PymtHouse deploys.

One process and one engine serve two generations of routes, so each payer has one allocation:

- the gateway's routes at the root (``/v1/chat/completions``, ``/v1/messages``, ...), for the models in
  the gateway's catalog (``GATEWAY_CATALOG_FILE``);
- the engine's own routes under ``GATEWAY_ENGINE_ROUTES_PREFIX`` (``/v2/v1/jobs``,
  ``/v2/v1/chat/completions``, ...), for the apps ``LPB_OPENAI_MODELS`` names and any app a job names.

Both admit what the engine's authenticators admit (``GATEWAY_AUTH=engine``): PymtHouse router tokens
and, exchanged for one, PymtHouse API keys (``supply.py``). Each job is paid from its caller's own
allocation (``GATEWAY_ALLOCATION_MODE=per_actor``), which PymtHouse allots when it mints the token.
"""

import contextlib
from collections.abc import Awaitable, Callable, Mapping
from typing import Protocol

from fastapi import FastAPI
from inference_gateway.app import create_app
from inference_gateway.config import LivepeerSettings
from inference_gateway.runtime import build_engine, load_livepeer_settings, load_settings
from livepeer_builder import EngineSettings, EngineSupply
from livepeer_builder.api import EngineApi

from pymthouse_engine.qwen_profiles import add_qwen_profiles, with_qwen_profiles
from pymthouse_engine.supply import engine_supply


class EngineBuilder(Protocol):
    """The gateway's ``build_engine``: the engine with the gateway's discovery and selection rules."""

    def __call__(
        self, settings: LivepeerSettings, *, supply: EngineSupply | None, engine_settings: EngineSettings
    ) -> Awaitable[EngineApi]: ...


def gateway_app(
    engine_settings: EngineSettings,
    env: Mapping[str, str],
    stack: contextlib.AsyncExitStack,
    *,
    build: EngineBuilder = build_engine,
) -> FastAPI:
    """The gateway's app over one engine built from ``engine_settings`` and PymtHouse's parts. What the
    parts open is closed by ``stack``, after the server has stopped the engine."""
    engine_settings = with_qwen_profiles(engine_settings)
    settings = load_settings(env)
    routes = load_livepeer_settings(settings, env)

    async def engine(options: LivepeerSettings) -> EngineApi:
        supply = engine_supply(engine_settings, env, stack)
        return await build(options, supply=supply, engine_settings=engine_settings)

    factory: Callable[[LivepeerSettings], Awaitable[EngineApi]] = engine
    app = create_app(settings=settings, livepeer_settings=routes, engine_factory=factory)
    prefix = settings.engine_routes_prefix
    add_qwen_profiles(
        app,
        models={*engine_settings.openai_models, *(route.name for route in routes.routes)},
        prefixes=("",) if prefix is None else ("", prefix),
    )
    return app
