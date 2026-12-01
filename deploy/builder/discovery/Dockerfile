# On-chain discovery for Railway.
# Context is the pymthouse repository root (scripts/railway-deploy-builder.sh).
# The binary is NE-Build-Track/livepeer-onchain-discovery
# 29c6ad9f4e7a876cccc7f5d0b00fe6c8e36445fa (main). The module path is that repository.
# The image checks the commit out and builds it, so the build does not depend on the module proxy.
FROM golang:1.27.3@sha256:f20d83a83e18dbd2a4714b8ffd4b30b287b6243962dd75608e86abcc63ba4efc AS build
ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly
ARG DISCOVERY_REF=29c6ad9f4e7a876cccc7f5d0b00fe6c8e36445fa
WORKDIR /src
RUN git init \
    && git remote add origin https://github.com/NE-Build-Track/livepeer-onchain-discovery.git \
    && git fetch --depth 1 origin "$DISCOVERY_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$DISCOVERY_REF" \
    && go build -trimpath -o /out/livepeer-onchain-discovery ./cmd/livepeer-onchain-discovery

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/livepeer-onchain-discovery /usr/local/bin/livepeer-onchain-discovery
COPY deploy/builder/discovery/entrypoint.sh /usr/local/bin/discovery-entrypoint
RUN chmod 755 /usr/local/bin/livepeer-onchain-discovery /usr/local/bin/discovery-entrypoint \
    && useradd --system --uid 10001 --home-dir /data lpb \
    && mkdir -p /data \
    && chown lpb:lpb /data
USER lpb
WORKDIR /data
# [::] is Railway's private network. SplitHostPort accepts [::]:8939.
ENV LIVEPEER_ONCHAIN_DISCOVERY_LISTEN=[::]:8939 \
    LIVEPEER_ONCHAIN_DISCOVERY_REFRESH_INTERVAL=30s
EXPOSE 8939
ENTRYPOINT ["/usr/local/bin/discovery-entrypoint"]
