"""Translate PymtHouse's Qwen model choices on every OpenAI request."""

import json
import logging
from collections.abc import Iterable

from fastapi import FastAPI
from livepeer_builder import EngineSettings
from livepeer_builder.api import EngineApi
from livepeer_builder.http.limits import DEFAULT_MAX_REQUEST_BYTES, RequestSizeLimit, RequestTooLarge, refusal
from livepeer_builder.http.replies import JOB_ID_HEADER
from starlette.requests import ClientDisconnect, Request
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_LOG = logging.getLogger(__name__)
_MODEL = "Qwen4-35B-A3B"
_ALIASES = {f"{_MODEL}-{effort}": effort for effort in ("low", "high", "xhigh", "off")}
_OFF = f"{_MODEL}-off"
_CHAT = "/v1/chat/completions"
_COMPLETIONS = "/v1/completions"


def with_qwen_profiles(settings: EngineSettings) -> EngineSettings:
    app = settings.openai_models.get(_MODEL)
    if app is None:
        return settings
    models = dict(settings.openai_models)
    for alias in _ALIASES:
        if models.setdefault(alias, app) != app:
            raise ValueError(f"Qwen profile {alias} must use the same runner app as {_MODEL}")
    return settings.model_copy(update={"openai_models": models})


def extend_qwen_profiles(app: FastAPI, engine: EngineApi) -> None:
    """For the engine's own app, which serves its OpenAI routes at the root."""
    apps = getattr(engine, "openai_apps", None)
    if apps is not None and _MODEL in apps.models:
        app.add_middleware(QwenProfiles)


def add_qwen_profiles(app: FastAPI, models: Iterable[str], prefixes: Iterable[str]) -> None:
    """For an app that serves OpenAI routes under each of ``prefixes`` ("" is the root), when one of the
    ``models`` it serves is the Qwen model."""
    if _MODEL in models:
        app.add_middleware(QwenProfiles, prefixes=tuple(prefixes))


class QwenProfiles:
    def __init__(self, app: ASGIApp, *, prefixes: tuple[str, ...] = ("",)) -> None:
        self.app = app
        self.chat = frozenset(prefix + _CHAT for prefix in prefixes)
        self.paths = self.chat | {prefix + _COMPLETIONS for prefix in prefixes}
        self.limited = RequestSizeLimit(self.rewrite, max_bytes=DEFAULT_MAX_REQUEST_BYTES)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "POST" and scope["path"] in self.paths:
            await self.limited(scope, receive, send)
        else:
            await self.app(scope, receive, send)

    async def rewrite(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            raw = await Request(scope, receive).body()
        except ClientDisconnect:
            return
        except RequestTooLarge as error:
            await refusal(error)(scope, receive, send)
            return

        report = None
        try:
            payload = json.loads(raw)
        except (ValueError, RecursionError):
            payload = None
        model = payload.get("model") if isinstance(payload, dict) else None
        if isinstance(model, str) and (model in _ALIASES or model == _MODEL):
            payload["model"] = _MODEL
            options = payload.get("chat_template_kwargs", {})
            if scope["path"] in self.chat and isinstance(options, dict):
                effort = _ALIASES.get(model, payload.get("reasoning_effort") or "high")
                thinking = model != _OFF
                payload["chat_template_kwargs"] = {**options, "enable_thinking": thinking}
                if thinking:
                    payload["reasoning_effort"] = effort
                else:
                    payload.pop("reasoning_effort", None)
                messages = payload.get("messages")
                tool_continuation = (
                    isinstance(messages, list)
                    and bool(messages)
                    and (isinstance(messages[-1], dict) and messages[-1].get("role") == "tool")
                )
                report = {
                    "event": "pymthouse.qwen_profile",
                    "requested_model": model,
                    "effort": effort if isinstance(effort, str) and effort in _ALIASES.values() else "unrecognized",
                    "thinking_enabled": thinking,
                    "tool_continuation": tool_continuation,
                }
            raw = json.dumps(payload, ensure_ascii=True, separators=(",", ":")).encode()
            headers = [(key, value) for key, value in scope["headers"] if key != b"content-length"]
            scope = {**scope, "headers": [*headers, (b"content-length", str(len(raw)).encode())]}

        sent = False

        async def replay() -> Message:
            nonlocal sent
            if sent:
                return await receive()
            sent = True
            return {"type": "http.request", "body": raw, "more_body": False}

        async def send_response(message: Message) -> None:
            if report is not None and message["type"] == "http.response.start":
                job_id = dict(message.get("headers", [])).get(JOB_ID_HEADER.lower().encode())
                if job_id:
                    _LOG.info("Qwen reasoning profile", extra={**report, "job_id": job_id.decode("ascii")})
            await send(message)

        await self.app(scope, replay, send_response)
