"""PymtHouse API keys at the router: an app user's key, exchanged for the router token it stands for.

OpenAI-compatible clients (Cursor, opencode) hold one static key. A worker takes JWTs only (builder-core
D45), so this authenticator, which PymtHouse supplies to the engine it deploys, exchanges the PymtHouse API
key a client sends for a router token at PymtHouse's token endpoint (RFC 8693,
``subject_token_type=urn:pymthouse:oauth:token-type:api_key``, ``resource`` = this worker's audience), and
lets the engine's own JWT authenticator verify that token. The actor, the tenant and the attributes a job
keeps are therefore exactly those of a router token.

- **Which credentials:** a bearer that starts with ``app_`` or ``pmth_``. Anything else is not ours
  (``None``), so JWTs and the engine's ``lpk_`` keys are unchanged.
- **Cache:** by the key's SHA-256, never the key. A token is kept until 30 s before it expires and for at
  most ``PYMTHOUSE_KEY_CACHE_S`` (300 s by default), which bounds how long a revoked key still works. A
  refusal is kept for 30 s. A failure to reach PymtHouse is never kept. One exchange runs per key at a
  time, and the cache holds at most 10,000 keys.
- **Answers:** a key PymtHouse does not know, or a revoked one, is 401; a key whose app cannot run jobs
  here (another worker, not on M4, no billing configuration) is 403 with PymtHouse's reason; PymtHouse
  unreachable, failing, or answering something unreadable is 503.

The key is never logged.
"""

import asyncio
import hashlib
import logging
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx
from livepeer_builder import EngineSettings
from livepeer_builder.adapters.auth import bearer_token
from livepeer_builder.contracts import ActorContext, AuthRequest
from livepeer_builder.errors import AccessDenied, NotAuthenticated, ProviderUnavailable
from livepeer_builder.protocols import Authenticator

_LOG = logging.getLogger(__name__)

KEY_PREFIXES = ("app_", "pmth_")
TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"
API_KEY_TOKEN_TYPE = "urn:pymthouse:oauth:token-type:api_key"
EXPIRY_MARGIN_S = 30.0
REFUSAL_TTL_S = 30.0
MAX_CACHED_KEYS = 10_000
DEFAULT_CACHE_S = 300.0
MAX_CACHE_S = 900.0
EXCHANGE_TIMEOUT_S = 10.0  # the mint may allot through this worker's admin API before it answers
MAX_REASON_LENGTH = 200
UNAVAILABLE = "PymtHouse could not exchange the API key; try again shortly"
UNKNOWN_KEY = "the API key is unknown or revoked"


@dataclass(frozen=True)
class ExchangeSettings:
    """Where and for what audience keys are exchanged. Built from the environment and the engine's own
    settings (``from_env``); ``None`` there means the worker takes no PymtHouse API key."""

    token_url: str
    resource: str
    cache_s: float = DEFAULT_CACHE_S

    @classmethod
    def from_env(cls, env: Mapping[str, str], engine: EngineSettings) -> "ExchangeSettings | None":
        token_url = env.get("PYMTHOUSE_TOKEN_URL", "").strip()
        if not token_url:
            return None
        if engine.role != "work":
            raise ValueError("PYMTHOUSE_TOKEN_URL is for a work engine (LPB_ROLE=work)")
        if "jwt" not in engine.auth or not engine.jwt_audience:
            raise ValueError("PYMTHOUSE_TOKEN_URL needs LPB_AUTH to include jwt, with LPB_JWT_AUDIENCE")
        url = urlsplit(token_url)
        allowed = ("https", "http") if engine.jwt_allow_http else ("https",)
        if url.scheme not in allowed or not url.hostname or url.username or url.password:
            raise ValueError("PYMTHOUSE_TOKEN_URL must be an https URL without credentials")
        audiences = engine.jwt_audience
        resource = audiences if isinstance(audiences, str) else audiences[0]
        return cls(token_url=token_url, resource=resource, cache_s=_cache_s(env))


def _cache_s(env: Mapping[str, str]) -> float:
    raw = env.get("PYMTHOUSE_KEY_CACHE_S", "").strip()
    if not raw:
        return DEFAULT_CACHE_S
    try:
        value = float(raw)
    except ValueError:
        raise ValueError("PYMTHOUSE_KEY_CACHE_S must be a number of seconds") from None
    if not 1 <= value <= MAX_CACHE_S:
        raise ValueError(f"PYMTHOUSE_KEY_CACHE_S must be between 1 and {MAX_CACHE_S:.0f}")
    return value


@dataclass(frozen=True)
class Exchanged:
    """PymtHouse's router token for the key, and how long it lives."""

    token: str
    expires_in_s: float


@dataclass(frozen=True)
class Refused:
    """PymtHouse's definite answer that the key cannot be used here."""

    error: type[NotAuthenticated] | type[AccessDenied]
    reason: str


Outcome = Exchanged | Refused


class TokenExchanger:
    """One RFC 8693 exchange at PymtHouse's token endpoint. Raises ``ProviderUnavailable`` when there is no
    definite answer, which is never cached."""

    def __init__(self, settings: ExchangeSettings, client: httpx.AsyncClient) -> None:
        self._settings = settings
        self._client = client

    async def exchange(self, key: str) -> Outcome:
        form = {
            "grant_type": TOKEN_EXCHANGE_GRANT,
            "subject_token": key,
            "subject_token_type": API_KEY_TOKEN_TYPE,
            "resource": self._settings.resource,
        }
        try:
            response = await self._client.post(self._settings.token_url, data=form)
        except httpx.HTTPError as error:
            _LOG.warning(
                "API key exchange failed",
                extra={"event": "api_key_exchange.unreachable", "error": type(error).__name__},
            )
            raise ProviderUnavailable(UNAVAILABLE) from None
        body = _json(response)
        if response.status_code == 200:
            return _exchanged(body)
        code = body.get("error") if isinstance(body.get("error"), str) else None
        if response.status_code in (400, 401) and code is not None:
            _LOG.info("API key refused", extra={"event": "api_key_exchange.refused", "error": code})
            return _refused(code, body.get("error_description"))
        _LOG.warning(
            "API key exchange failed",
            extra={"event": "api_key_exchange.failed", "status": response.status_code, "error": code},
        )
        raise ProviderUnavailable(UNAVAILABLE)


def _json(response: httpx.Response) -> dict[str, Any]:
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _exchanged(body: dict[str, Any]) -> Exchanged:
    token, expires_in = body.get("access_token"), body.get("expires_in")
    if (
        not isinstance(token, str)
        or not token
        or isinstance(expires_in, bool)
        or not isinstance(expires_in, int | float)
    ):
        _LOG.warning("API key exchange answer unreadable", extra={"event": "api_key_exchange.unreadable"})
        raise ProviderUnavailable(UNAVAILABLE)
    return Exchanged(token=token, expires_in_s=float(expires_in))


def _refused(error: str, description: object) -> Refused:
    if error in ("invalid_grant", "invalid_client"):
        return Refused(NotAuthenticated, UNKNOWN_KEY)
    reason = description if isinstance(description, str) and description else error
    return Refused(AccessDenied, f"this API key cannot run jobs here: {reason[:MAX_REASON_LENGTH]}")


@dataclass(frozen=True)
class _Cached:
    outcome: Outcome
    until: float


class ExchangedKeyAuthenticator:
    """A PymtHouse API key, as the router token PymtHouse exchanges it for (see the module docstring)."""

    def __init__(
        self,
        exchanger: TokenExchanger,
        jwt: Authenticator,
        *,
        cache_s: float = DEFAULT_CACHE_S,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = MAX_CACHED_KEYS,
    ) -> None:
        self._exchanger = exchanger
        self._jwt = jwt
        self._cache_s = cache_s
        self._clock = clock
        self._max_keys = max_keys
        self._cache: OrderedDict[str, _Cached] = OrderedDict()
        self._pending: dict[str, asyncio.Task[Outcome]] = {}

    async def authenticate(self, request: AuthRequest) -> ActorContext | None:
        key = bearer_token(request)
        if key is None or not key.startswith(KEY_PREFIXES):
            return None
        digest = hashlib.sha256(key.encode()).hexdigest()
        cached = self._cached(digest)
        if isinstance(cached, Refused):
            raise cached.error(cached.reason)
        if cached is not None:
            try:
                return await self._verified(request, cached)
            except NotAuthenticated:
                self._cache.pop(digest, None)  # e.g. PymtHouse rotated its signing key: exchange again
        outcome = await self._exchange(digest, key)
        if isinstance(outcome, Refused):
            raise outcome.error(outcome.reason)
        return await self._verified(request, outcome)

    def challenge(self) -> str | None:
        return None  # the JWT authenticator announces the bearer scheme

    async def _verified(self, request: AuthRequest, outcome: Exchanged) -> ActorContext:
        """The engine's JWT authenticator's actor for PymtHouse's token, as if the caller had sent it."""
        headers = {**request.headers, "authorization": f"Bearer {outcome.token}"}
        actor = await self._jwt.authenticate(request.model_copy(update={"headers": headers}))
        if actor is None:  # PymtHouse's token is not for this engine's issuer: a configuration error
            _LOG.error("exchanged token not accepted", extra={"event": "api_key_exchange.foreign_token"})
            raise ProviderUnavailable(UNAVAILABLE)
        return actor

    def _cached(self, digest: str) -> Outcome | None:
        entry = self._cache.get(digest)
        if entry is None:
            return None
        if entry.until <= self._clock():
            del self._cache[digest]
            return None
        self._cache.move_to_end(digest)
        return entry.outcome

    async def _exchange(self, digest: str, key: str) -> Outcome:
        """One exchange per key at a time: a request that finds one running waits for it. The exchange is
        shielded, so a caller that goes away does not cancel it for the others."""
        task = self._pending.get(digest)
        if task is None:
            task = asyncio.get_running_loop().create_task(self._exchanger.exchange(key))
            self._pending[digest] = task
            task.add_done_callback(lambda done: self._settle(digest, done))
        return await asyncio.shield(task)

    def _settle(self, digest: str, task: "asyncio.Task[Outcome]") -> None:
        self._pending.pop(digest, None)
        if task.cancelled() or task.exception() is not None:
            return  # no definite answer: the next request asks again
        outcome = task.result()
        lifetime = (
            min(self._cache_s, outcome.expires_in_s - EXPIRY_MARGIN_S)
            if isinstance(outcome, Exchanged)
            else REFUSAL_TTL_S
        )
        if lifetime <= 0:
            return
        self._cache[digest] = _Cached(outcome, self._clock() + lifetime)
        self._cache.move_to_end(digest)
        while len(self._cache) > self._max_keys:
            self._cache.popitem(last=False)
