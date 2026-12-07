import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from livepeer_builder import EngineSettings
from livepeer_builder.http.replies import JOB_ID_HEADER
from starlette.responses import StreamingResponse

from pymthouse_engine.qwen_profiles import extend_qwen_profiles, with_qwen_profiles

MODEL = "Qwen4-35B-A3B"


def test_aliases_are_added_only_to_the_configured_qwen_runner():
    original = EngineSettings(openai_models={MODEL: "qwen-runner", "other": "other-runner"})
    mapped = with_qwen_profiles(original)
    assert mapped.openai_models == {
        MODEL: "qwen-runner",
        **{f"{MODEL}-{suffix}": "qwen-runner" for suffix in ("low", "high", "xhigh", "off")},
        "other": "other-runner",
    }
    assert len(original.openai_models) == 2
    assert with_qwen_profiles(EngineSettings()).openai_models == {}
    with pytest.raises(ValueError, match="same runner"):
        with_qwen_profiles(EngineSettings(openai_models={MODEL: "qwen-runner", f"{MODEL}-off": "other"}))


@pytest.fixture
def client():
    app = FastAPI()
    extend_qwen_profiles(app, SimpleNamespace(openai_apps=SimpleNamespace(models={MODEL: "qwen-runner"})))

    @app.post("/v1/chat/completions")
    @app.post("/v1/completions")
    async def echo(request: Request):
        return StreamingResponse(
            iter([b"data: " + await request.body() + b"\n\n", b"data: [DONE]\n\n"]),
            media_type="text/event-stream",
            headers={JOB_ID_HEADER: "test-job"},
        )

    with TestClient(app) as browser:
        yield browser


@pytest.mark.parametrize(
    ("model", "explicit", "effort", "thinking"),
    [
        (MODEL, None, "high", True),
        (MODEL, "low", "low", True),
        (f"{MODEL}-low", "high", "low", True),
        (f"{MODEL}-high", "low", "high", True),
        (f"{MODEL}-xhigh", None, "xhigh", True),
        (f"{MODEL}-off", "high", None, False),
    ],
)
def test_profile_survives_tool_continuation(client, model, explicit, effort, thinking):
    call = {"id": "call123", "type": "function", "function": {"name": "read", "arguments": "{}"}}
    prior_messages = [
        {"role": "user", "content": "Use the read tool."},
        {"role": "assistant", "tool_calls": [call], "reasoning_content": "Use read."},
        {"role": "tool", "tool_call_id": "call123", "content": "fixture"},
    ]
    payload = {
        "model": model,
        "messages": prior_messages,
        "stream": True,
        "chat_template_kwargs": {"enable_thinking": not thinking, "other_option": 3},
    }
    if explicit is not None:
        payload["reasoning_effort"] = explicit
    response = client.post("/v1/chat/completions", json=payload)
    first, _, done = response.text.splitlines()[:3]
    routed = json.loads(first.removeprefix("data: "))
    assert response.status_code == 200 and response.headers[JOB_ID_HEADER] == "test-job"
    assert done == "data: [DONE]"
    assert routed["model"] == MODEL
    assert routed["chat_template_kwargs"] == {"enable_thinking": thinking, "other_option": 3}
    assert routed.get("reasoning_effort") == effort
    assert ("reasoning_effort" in routed) == thinking
    assert routed["messages"] == prior_messages


def test_other_model_body_is_preserved_and_text_alias_resolves(client):
    raw = b'{ "model": "other", "reasoning_effort": "medium" }'
    assert client.post("/v1/chat/completions", content=raw).content.startswith(b"data: " + raw)
    text = client.post("/v1/completions", json={"model": f"{MODEL}-high", "prompt": "test"})
    assert json.loads(text.text.splitlines()[0].removeprefix("data: ")) == {"model": MODEL, "prompt": "test"}
