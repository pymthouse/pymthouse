# Builds builder-core for Railway, as the clearinghouse or the work engine (LPB_ROLE).
# Context is a livepeer-builder-core checkout with deploy/builder/engine copied in
# (scripts/railway-deploy-builder.sh).
FROM python:3.12.7-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN pip install --no-cache-dir ".[server,postgres]"
COPY deploy/builder/engine/entrypoint.py /usr/local/bin/entrypoint.py
COPY deploy/builder/engine/pymthouse_engine /usr/local/lib/pymthouse/pymthouse_engine
RUN chmod 0755 /usr/local/bin/entrypoint.py \
    && useradd --system --uid 10001 --home-dir /data lpb \
    && mkdir -p /data \
    && chown lpb:lpb /data
USER lpb
WORKDIR /data
# LPB_DISCOVERY_URL stays off this image. The clearinghouse service sets it. A work-role
# service leaves it unset so the engine uses the clearinghouse runner list.
# No LPB_ALLOCATION_MODE: per_actor is builder-core's only mode (D82), and the setting was removed.
ENV PYTHONPATH=/usr/local/lib/pymthouse \
    LPB_AUTO_MIGRATE=false \
    LPB_HTTP_HOST=0.0.0.0 \
    LPB_HTTP_PORT=8080
EXPOSE 8080
ENTRYPOINT ["python3", "-u", "/usr/local/bin/entrypoint.py"]
