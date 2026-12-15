# On-chain discovery for Railway.
# Context is the pymthouse repository root (scripts/railway-deploy-builder.sh).
# The binary is NE-Build-Track/livepeer-onchain-discovery
# 75a71b51cace81d614cca15c9d2b199b4065245c (main). The module path is that repository.
# The image checks the commit out and builds it, so the build does not depend on the module proxy.
# go.mod requires Go 1.27.5; GOTOOLCHAIN=local means the image must provide it.
FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build
ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly
ARG DISCOVERY_REF=75a71b51cace81d614cca15c9d2b199b4065245c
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
COPY deploy/builder/discovery-chain/entrypoint.sh /usr/local/bin/discovery-entrypoint
RUN chmod 755 /usr/local/bin/livepeer-onchain-discovery /usr/local/bin/discovery-entrypoint \
    && useradd --system --uid 10001 --home-dir /data lpb \
    && mkdir -p /data \
    && chown lpb:lpb /data
USER lpb
WORKDIR /data
# [::] is Railway's private network. SplitHostPort accepts [::]:8939.
# The directory reload default is 1h, so a new on-chain registration can stay invisible for up
# to an hour. Reloads are fail-safe (a failed load keeps the previous sources) and a successful
# reload probes immediately, so 5m surfaces registrations quickly without extra RPC load.
ENV LIVEPEER_ONCHAIN_DISCOVERY_LISTEN=[::]:8939 \
    LIVEPEER_ONCHAIN_DISCOVERY_REFRESH_INTERVAL=30s \
    LIVEPEER_ONCHAIN_DISCOVERY_DIRECTORY_INTERVAL=5m
EXPOSE 8939
ENTRYPOINT ["/usr/local/bin/discovery-entrypoint"]
