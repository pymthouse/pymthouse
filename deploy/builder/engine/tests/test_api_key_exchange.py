"""The router's PymtHouse API-key authenticator (pymthouse_engine/api_key_exchange.py)."""

import asyncio
import contextlib
import logging
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest
from livepeer_builder import EngineSettings
from livepeer_builder.adapters.jwt import JwtBearerAuthenticator
from livepeer_builder.contracts import ActorContext, AuthRequest
from livepeer_builder.errors import AccessDenied, NotAuthenticated, ProviderUnavailable

from pymthouse_engine.api_key_exchange import (
    API_KEY_TOKEN_TYPE,
    TOKEN_EXCHANGE_GRANT,
    Exchanged,
    ExchangedKeyAuthenticator,
    ExchangeSettings,
    Outcome,
    Refused,
    TokenExchanger,
)
from pymthouse_engine.supply import engine_supply

TOKEN_URL = "https://pymthouse.example.test/api/v1/oidc/token"
AUDIENCE = "https://router.example.test"
KEY = "app_0123456789abcdef01234567_pmth_secret"
SETTINGS = ExchangeSettings(token_url=TOKEN_URL, resource=AUDIENCE)


def request_with(authorization: str | None) -> AuthRequest:
    headers = {} if authorization is None else {"authorization": authorization}
    return AuthRequest(method="POST", path="/v1/chat/completions", headers=headers)


def engine(**fields: Any) -> EngineSettings:
    base: dict[str, Any] = {
        "role": "work",
        "auth": ("jwt", "api_keys"),
        "jwt_issuer": "https://pymthouse.example.test",
        "jwt_audience": AUDIENCE,
        "jwt_tenant_claim": "tenant_id",
    }
    return EngineSettings.model_construct(**(base | fields))


# --- the exchange -----------------------------------------------------------------------------------


def exchanger(handler: Callable[[httpx.Request], httpx.Response]) -> TokenExchanger:
    return TokenExchanger(SETTINGS, httpx.AsyncClient(transport=httpx.MockTransport(handler)))


def test_the_exchange_posts_the_key_as_an_rfc_8693_subject_for_this_worker() -> None:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"access_token": "jwt-1", "token_type": "Bearer", "expires_in": 900})

    assert asyncio.run(exchanger(answer).exchange(KEY)) == Exchanged(token="jwt-1", expires_in_s=900.0)
    [sent] = seen
    assert (sent.method, str(sent.url)) == ("POST", TOKEN_URL)
    assert parse_qs(sent.content.decode()) == {
        "grant_type": [TOKEN_EXCHANGE_GRANT],
        "subject_token": [KEY],
        "subject_token_type": [API_KEY_TOKEN_TYPE],
        "resource": [AUDIENCE],
    }
    assert "authorization" not in sent.headers, "the key is the credential: no client authentication"


@pytest.mark.parametrize("error", ["invalid_grant", "invalid_client"])
def test_an_unknown_or_revoked_key_is_refused_as_not_authenticated(error: str) -> None:
    outcome = asyncio.run(exchanger(lambda _: httpx.Response(400, json={"error": error})).exchange(KEY))
    assert outcome == Refused(NotAuthenticated, "the API key is unknown or revoked")


def test_a_key_whose_app_cannot_run_jobs_here_is_refused_with_pymthouses_reason() -> None:
    body = {"error": "invalid_target", "error_description": "This app's jobs run on the worker https://other"}
    outcome = asyncio.run(exchanger(lambda _: httpx.Response(400, json=body)).exchange(KEY))
    assert outcome == Refused(
        AccessDenied, "this API key cannot run jobs here: This app's jobs run on the worker https://other"
    )
    long = {"error": "invalid_request", "error_description": "x" * 500}
    refused = asyncio.run(exchanger(lambda _: httpx.Response(400, json=long)).exchange(KEY))
    assert isinstance(refused, Refused) and len(refused.reason) < 250


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(503, json={"error": "temporarily_unavailable"}),
        httpx.Response(500, text="boom"),
        httpx.Response(400, text="not json"),
        httpx.Response(200, text="not json"),
        httpx.Response(200, json={"token_type": "Bearer"}),
        httpx.Response(200, json={"access_token": "jwt", "expires_in": "900"}),
        httpx.Response(200, json={"access_token": "jwt", "expires_in": True}),
    ],
)
def test_no_definite_answer_is_provider_unavailable(response: httpx.Response) -> None:
    with pytest.raises(ProviderUnavailable):
        asyncio.run(exchanger(lambda _: response).exchange(KEY))


def test_pymthouse_unreachable_is_provider_unavailable() -> None:
    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    with pytest.raises(ProviderUnavailable):
        asyncio.run(exchanger(unreachable).exchange(KEY))


# --- the authenticator ------------------------------------------------------------------------------


class FakeExchanger:
    """Answers each exchange from ``outcomes`` in turn (an exception is raised), and counts them."""

    def __init__(self, *outcomes: Outcome | Exception, gate: asyncio.Event | None = None) -> None:
        self.outcomes = list(outcomes)
        self.keys: list[str] = []
        self.gate = gate

    async def exchange(self, key: str) -> Outcome:
        self.keys.append(key)
        if self.gate is not None:
            await self.gate.wait()
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class FakeJwt:
    """The engine's JWT authenticator: accepts ``jwt-*`` tokens unless they are in ``rejected``."""

    def __init__(self) -> None:
        self.rejected: set[str] = set()
        self.verified: list[str] = []

    async def authenticate(self, request: AuthRequest) -> ActorContext | None:
        token = (request.header("authorization") or "").removeprefix("Bearer ")
        if not token.startswith("jwt-"):
            return None
        if token in self.rejected:
            raise NotAuthenticated("expired")
        self.verified.append(token)
        return ActorContext(actor_id="eu_1", tenant_id="t_1", attributes={"client_id": "app_1"})

    def challenge(self) -> str | None:
        return 'Bearer realm="livepeer-builder"'


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def authenticator(
    fake: FakeExchanger, jwt: FakeJwt | None = None, clock: Clock | None = None, **kwargs: Any
) -> ExchangedKeyAuthenticator:
    return ExchangedKeyAuthenticator(
        fake,  # type: ignore[arg-type]
        jwt or FakeJwt(),
        clock=clock or Clock(),
        **kwargs,
    )


def authenticate(auth: ExchangedKeyAuthenticator, key: str | None = KEY) -> ActorContext | None:
    return asyncio.run(auth.authenticate(request_with(None if key is None else f"Bearer {key}")))


@pytest.mark.parametrize(
    "authorization",
    [None, "Bearer eyJhbGciOi.x.y", "Bearer lpk_admin", "Basic YXBwXzE6cw==", "Bearer jwt-1"],
)
def test_any_other_credential_is_not_ours(authorization: str | None) -> None:
    fake = FakeExchanger()
    auth = authenticator(fake)
    assert asyncio.run(auth.authenticate(request_with(authorization))) is None
    assert fake.keys == []
    assert auth.challenge() is None


@pytest.mark.parametrize("key", [KEY, "pmth_bare_secret"])
def test_a_key_is_the_actor_of_the_router_token_it_is_exchanged_for(key: str) -> None:
    jwt = FakeJwt()
    auth = authenticator(FakeExchanger(Exchanged("jwt-1", 900)), jwt)
    actor = authenticate(auth, key)
    assert actor is not None and (actor.actor_id, actor.attributes) == ("eu_1", {"client_id": "app_1"})
    assert jwt.verified == ["jwt-1"]


def test_the_token_is_kept_until_the_cache_window_or_30_seconds_before_it_expires() -> None:
    clock = Clock()
    fake = FakeExchanger(Exchanged("jwt-1", 900), Exchanged("jwt-2", 100), Exchanged("jwt-3", 900))
    jwt = FakeJwt()
    auth = authenticator(fake, jwt, clock, cache_s=300)
    authenticate(auth)
    clock.now += 299
    authenticate(auth)
    assert len(fake.keys) == 1, "within the cache window: one exchange"
    clock.now += 1
    authenticate(auth)  # the window closed: exchanged again, for a token of 100 s
    clock.now += 69
    authenticate(auth)
    clock.now += 1
    authenticate(auth)  # 30 s before that token expires
    assert len(fake.keys) == 3
    assert jwt.verified == ["jwt-1", "jwt-1", "jwt-2", "jwt-2", "jwt-3"]


def test_a_refusal_is_kept_for_30_seconds_and_never_verified() -> None:
    clock = Clock()
    fake = FakeExchanger(
        Refused(NotAuthenticated, "the API key is unknown or revoked"),
        Refused(AccessDenied, "this API key cannot run jobs here: no"),
    )
    jwt = FakeJwt()
    auth = authenticator(fake, jwt, clock)
    for _ in range(2):
        with pytest.raises(NotAuthenticated, match="unknown or revoked"):
            authenticate(auth)
    assert len(fake.keys) == 1
    clock.now += 30
    with pytest.raises(AccessDenied, match="cannot run jobs here"):
        authenticate(auth)
    assert len(fake.keys) == 2
    assert jwt.verified == []


def test_pymthouse_unavailable_is_not_kept() -> None:
    fake = FakeExchanger(ProviderUnavailable("down"), Exchanged("jwt-1", 900))
    auth = authenticator(fake)
    with pytest.raises(ProviderUnavailable):
        authenticate(auth)
    assert authenticate(auth) is not None
    assert len(fake.keys) == 2


def test_a_kept_token_the_engine_rejects_is_exchanged_again_once() -> None:
    jwt = FakeJwt()
    fake = FakeExchanger(Exchanged("jwt-1", 900), Exchanged("jwt-2", 900))
    auth = authenticator(fake, jwt)
    authenticate(auth)
    jwt.rejected.add("jwt-1")  # e.g. PymtHouse withdrew the key that signed it
    assert authenticate(auth) is not None
    assert jwt.verified == ["jwt-1", "jwt-2"]
    jwt.rejected.add("jwt-2")
    fake.outcomes.append(Exchanged("jwt-2", 900))
    with pytest.raises(NotAuthenticated):  # a fresh token the engine rejects is the answer
        authenticate(auth)


def test_a_token_for_another_issuer_is_a_configuration_error() -> None:
    auth = authenticator(FakeExchanger(Exchanged("not-a-jwt-for-this-engine", 900)))
    with pytest.raises(ProviderUnavailable):
        authenticate(auth)


def test_one_exchange_runs_per_key_at_a_time() -> None:
    async def scenario() -> list[ActorContext | None]:
        gate = asyncio.Event()
        fake = FakeExchanger(Exchanged("jwt-1", 900), gate=gate)
        auth = authenticator(fake)
        waiting = [asyncio.create_task(auth.authenticate(request_with(f"Bearer {KEY}"))) for _ in range(5)]
        await asyncio.sleep(0)
        gate.set()
        actors = await asyncio.gather(*waiting)
        assert len(fake.keys) == 1
        return actors

    assert all(actor is not None for actor in asyncio.run(scenario()))


def test_a_caller_that_goes_away_does_not_cancel_the_exchange_for_the_others() -> None:
    async def scenario() -> None:
        gate = asyncio.Event()
        fake = FakeExchanger(Exchanged("jwt-1", 900), gate=gate)
        auth = authenticator(fake)
        first = asyncio.create_task(auth.authenticate(request_with(f"Bearer {KEY}")))
        second = asyncio.create_task(auth.authenticate(request_with(f"Bearer {KEY}")))
        await asyncio.sleep(0)
        first.cancel()
        gate.set()
        assert await second is not None
        assert len(fake.keys) == 1

    asyncio.run(scenario())


def test_the_cache_holds_at_most_max_keys_dropping_the_least_recent() -> None:
    fake = FakeExchanger(*(Exchanged(f"jwt-{n}", 900) for n in range(4)))
    auth = authenticator(fake, max_keys=2)
    authenticate(auth, "app_a")
    authenticate(auth, "app_b")
    authenticate(auth, "app_a")  # most recent now
    authenticate(auth, "app_c")  # drops app_b
    authenticate(auth, "app_a")
    authenticate(auth, "app_b")
    assert fake.keys == ["app_a", "app_b", "app_c", "app_b"]


def test_the_key_is_never_logged(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    answers = iter(
        [
            httpx.Response(400, json={"error": "invalid_grant"}),
            httpx.Response(503, json={"error": "temporarily_unavailable"}),
            httpx.Response(200, text="?"),
        ]
    )
    exchange = exchanger(lambda _: next(answers))
    for _ in range(3):
        with contextlib.suppress(ProviderUnavailable):
            asyncio.run(exchange.exchange(KEY))
    assert caplog.records
    logged = " ".join(f"{record.getMessage()} {record.__dict__}" for record in caplog.records)
    assert "secret" not in logged


# --- settings and supply ----------------------------------------------------------------------------


def test_no_token_url_means_no_api_keys_and_the_engines_defaults() -> None:
    assert ExchangeSettings.from_env({}, engine()) is None


def test_the_settings_come_from_the_environment_and_the_engines_audience() -> None:
    env = {"PYMTHOUSE_TOKEN_URL": TOKEN_URL, "PYMTHOUSE_KEY_CACHE_S": "120"}
    assert ExchangeSettings.from_env(env, engine(jwt_audience=(AUDIENCE,))) == ExchangeSettings(
        TOKEN_URL, AUDIENCE, 120.0
    )
    assert ExchangeSettings.from_env(env, engine()) == ExchangeSettings(TOKEN_URL, AUDIENCE, 120.0)
    assert ExchangeSettings.from_env({"PYMTHOUSE_TOKEN_URL": TOKEN_URL}, engine()).cache_s == 300.0  # type: ignore[union-attr]


@pytest.mark.parametrize(
    ("env", "fields", "message"),
    [
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL}, {"role": "clearinghouse"}, "work engine"),
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL}, {"auth": ("api_keys",)}, "LPB_AUTH"),
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL}, {"jwt_audience": None}, "LPB_JWT_AUDIENCE"),
        ({"PYMTHOUSE_TOKEN_URL": "http://pymthouse.example.test/token"}, {}, "https"),
        ({"PYMTHOUSE_TOKEN_URL": "https://u:p@pymthouse.example.test/token"}, {}, "https"),
        ({"PYMTHOUSE_TOKEN_URL": "pymthouse.example.test/token"}, {}, "https"),
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL, "PYMTHOUSE_KEY_CACHE_S": "0"}, {}, "between 1 and 900"),
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL, "PYMTHOUSE_KEY_CACHE_S": "901"}, {}, "between 1 and 900"),
        ({"PYMTHOUSE_TOKEN_URL": TOKEN_URL, "PYMTHOUSE_KEY_CACHE_S": "soon"}, {}, "number of seconds"),
    ],
)
def test_a_misconfigured_worker_refuses_to_start(env: dict[str, str], fields: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        ExchangeSettings.from_env(env, engine(**fields))


def test_http_is_allowed_only_where_the_engine_allows_an_http_issuer() -> None:
    env = {"PYMTHOUSE_TOKEN_URL": "http://localhost:3001/api/v1/oidc/token"}
    assert ExchangeSettings.from_env(env, engine(jwt_allow_http=True)) is not None


def test_the_supply_is_the_engines_jwt_authenticator_then_the_api_key_one_and_closes_them() -> None:
    async def scenario() -> None:
        async with contextlib.AsyncExitStack() as stack:
            assert engine_supply(engine(), {}, stack) is None
            supply = engine_supply(engine(), {"PYMTHOUSE_TOKEN_URL": TOKEN_URL}, stack)
            assert supply is not None
            jwt, api_keys = supply.authenticators  # type: ignore[misc]
            assert isinstance(jwt, JwtBearerAuthenticator)
            assert isinstance(api_keys, ExchangedKeyAuthenticator)

    asyncio.run(scenario())


# --- with the engine's own JWT verifier -------------------------------------------------------------


def test_pymthouses_router_token_through_the_engines_jwt_verifier_gives_the_users_actor_and_attributes() -> None:
    """The exchanged token is checked by the engine's real JwtBearerAuthenticator, configured as the
    worker is (deploy/builder/README.md), so a key's jobs keep the attributes PymtHouse's usage reads."""
    import json
    import time as wall

    import jwt as pyjwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from livepeer_builder.adapters.jwt import JwksCache
    from livepeer_builder.adapters.jwt_claims import JwtSettings

    issuer = "https://pymthouse.example.test/api/v1/oidc"
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = json.loads(pyjwt.algorithms.RSAAlgorithm.to_jwk(private.public_key()))
    jwks = {"keys": [public_jwk | {"kid": "k1", "alg": "RS256", "use": "sig"}]}
    now = int(wall.time())
    claims = {
        "iss": issuer,
        "aud": AUDIENCE,
        "sub": "eu_42",
        "tenant_id": "t_owner",
        "client_id": "app_0123456789abcdef01234567",
        "external_user_id": "user-7",
        "billing_subject_key": "sbx_eu_42",
        "scope": "discover jobs.run jobs.read costs.read events.read",
        "jti": "j-1",
        "iat": now,
        "nbf": now,
        "exp": now + 900,
    }
    token = pyjwt.encode(claims, private, algorithm="RS256", headers={"kid": "k1", "typ": "at+jwt"})
    jwks_client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=jwks)))
    verifier = JwtBearerAuthenticator(
        JwtSettings(
            issuer=issuer,
            audience=AUDIENCE,
            tenant_claim="tenant_id",
            attribute_claims=(
                ("client_id", "client_id"),
                ("external_user_id", "external_user_id"),
                ("billing_subject", "billing_subject_key"),
            ),
        ),
        JwksCache(jwks_client, issuer, "https://pymthouse.example.test/jwks"),
    )
    # The engine tries the JWT authenticator first: it must pass over a PymtHouse key, not refuse it, or the
    # chain would stop at 401 before the exchange.
    for key in (KEY, "pmth_bare-secret"):
        assert asyncio.run(verifier.authenticate(request_with(f"Bearer {key}"))) is None
    answer = {"access_token": token, "token_type": "Bearer", "expires_in": 900}
    exchange = exchanger(lambda _: httpx.Response(200, json=answer))
    auth = ExchangedKeyAuthenticator(exchange, verifier)

    actor = asyncio.run(auth.authenticate(request_with(f"Bearer {KEY}")))

    assert actor is not None
    assert (actor.actor_id, actor.tenant_id, actor.credential_kind) == ("eu_42", "t_owner", "actor")
    assert actor.attributes == {
        "client_id": "app_0123456789abcdef01234567",
        "external_user_id": "user-7",
        "billing_subject": "sbx_eu_42",
    }
    assert {"jobs.run", "discover"} <= actor.permissions
