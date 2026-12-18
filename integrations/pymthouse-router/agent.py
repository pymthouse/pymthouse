# OpenAI Agents SDK — pymthouse OpenAI-compatible router
# Install: uv pip install openai-agents
# Env:     set -a; . /home/elite/repos/keys.key; set +a
#
# The router serves /v1/chat/completions only (no /v1/responses), so the
# chat-completions model class is used here.

import os
from agents import Agent, AsyncOpenAI, OpenAIChatCompletionsModel, set_tracing_disabled

set_tracing_disabled(True)

client = AsyncOpenAI(
    base_url=os.environ["PYMTHOUSE_BASE_URL"],
    api_key=os.environ["PYMTHOUSE_TOKEN"],
    max_retries=0,
)
agent = Agent(
    name="PymtHouse assistant",
    model=OpenAIChatCompletionsModel(
        model="Qwen4-35B-A3B", openai_client=client
    ),
)