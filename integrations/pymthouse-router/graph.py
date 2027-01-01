# LangGraph — pymthouse OpenAI-compatible router
# Install: uv pip install langgraph langchain-openai
# Env:     set -a; . /home/elite/repos/keys.key; set +a

import os
from langchain_openai import ChatOpenAI
from langgraph.graph import START, END, MessagesState, StateGraph

llm = ChatOpenAI(
    model="Qwen4-35B-A3B",
    base_url=os.environ["PYMTHOUSE_BASE_URL"],
    api_key=os.environ["PYMTHOUSE_TOKEN"],
    use_responses_api=False,
    max_retries=0,
)


def call_model(state: MessagesState):
    return {"messages": [llm.invoke(state["messages"])]}


graph = StateGraph(MessagesState)
graph.add_node("agent", call_model)
graph.add_edge(START, "agent")
graph.add_edge("agent", END)
app = graph.compile()