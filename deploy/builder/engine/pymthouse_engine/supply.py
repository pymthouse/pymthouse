"""What PymtHouse supplies to the engine it deploys (builder-core ``EngineSupply``).

Supplying authenticators replaces the engine's default ones, which are its JWT authenticator alone
(LPB_AUTH with jwt); the engine's ``lpk_`` keys (LPB_AUTH with api_keys) are still added after them. So a
worker that takes PymtHouse API keys is supplied its own JWT authenticator, first, and the API-key
authenticator, which verifies each exchanged token with it.

Without ``PYMTHOUSE_TOKEN_URL`` nothing is supplied and the engine builds its defaults, as on the
clearinghouse.
"""

import contextlib
from collections.abc import Mapping

import httpx
from livepeer_builder import EngineSettings, EngineSupply
from livepeer_builder.adapters.jwt import jwt_authenticator

from pymthouse_engine.api_key_exchange import (
    EXCHANGE_TIMEOUT_S,
    ExchangedKeyAuthenticator,
    ExchangeSettings,
    TokenExchanger,
)


def engine_supply(
    settings: EngineSettings, env: Mapping[str, str], stack: contextlib.AsyncExitStack
) -> EngineSupply | None:
    """The parts to supply, or ``None`` for the engine's defaults. What it opens is closed by ``stack``,
    since the engine never closes a supplied part."""
    exchange = ExchangeSettings.from_env(env, settings)
    if exchange is None:
        return None
    jwt = jwt_authenticator(settings)
    stack.push_async_callback(jwt.aclose)
    client = httpx.AsyncClient(timeout=EXCHANGE_TIMEOUT_S, follow_redirects=False)
    stack.push_async_callback(client.aclose)
    api_keys = ExchangedKeyAuthenticator(TokenExchanger(exchange, client), jwt, cache_s=exchange.cache_s)
    return EngineSupply(authenticators=(jwt, api_keys))
