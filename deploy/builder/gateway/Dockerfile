# syntax=docker/dockerfile:1
# Builds the platform worker for Railway: the inference gateway with builder-core embedded, and
# PymtHouse's parts (authenticators, Qwen profiles) supplied to it.
# Context is an inference-gateway checkout at stack.json's inferenceGateway.ref, with
# deploy/builder/engine/pymthouse_engine and deploy/builder/gateway copied in under pymthouse/
# (scripts/railway-deploy-builder.sh). builder-core is the commit the gateway's uv.lock names, which
# the deploy script holds to stack.json's builderCore.ref: the clearinghouse and the worker run one
# engine.
FROM python:3.12-slim-bookworm AS python
COPY --from=ghcr.io/astral-sh/uv:0.12.12 /uv /uvx /bin/
# builder-core is installed from its git repository.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/app/.venv
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project --extra postgres
COPY src ./src
COPY LICENSE ./
RUN uv sync --frozen --no-dev --extra postgres

FROM python:3.12-slim-bookworm AS app
WORKDIR /app
COPY --from=python /app/.venv /app/.venv
COPY --from=python /app/src /app/src
COPY pymthouse/entrypoint.py /usr/local/bin/entrypoint.py
COPY pymthouse/catalog.json /usr/local/lib/pymthouse/catalog.json
COPY pymthouse/pymthouse_engine /usr/local/lib/pymthouse/pymthouse_engine
RUN chmod 0755 /usr/local/bin/entrypoint.py \
    && useradd --system --uid 10001 --home-dir /data lpb \
    && mkdir -p /data \
    && chown lpb:lpb /data
USER lpb
WORKDIR /data
# What this image is, rather than what a deployment chooses: the engine checks every caller, each
# caller pays from their own allocation, and the gateway keeps no ledger of its own (OpenMeter bills
# from the engine's job events). The engine's routes are V2, under /v2; while callers move there,
# engine paths the gateway does not define are also answered at the root.
# LPB_* stays on the service, as for the engine image; no LPB_DISCOVERY_URL (the clearinghouse's
# runner list).
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONPATH=/usr/local/lib/pymthouse \
    LPB_AUTO_MIGRATE=false \
    GATEWAY_BACKEND=livepeer \
    GATEWAY_AUTH=engine \
    GATEWAY_ALLOCATION_MODE=per_actor \
    GATEWAY_CATALOG_FILE=/usr/local/lib/pymthouse/catalog.json \
    GATEWAY_ENGINE_ROUTES_PREFIX=/v2 \
    GATEWAY_ENGINE_ROUTES_FALLBACK=true
EXPOSE 8080
STOPSIGNAL SIGTERM
ENTRYPOINT ["python", "-u", "/usr/local/bin/entrypoint.py"]
