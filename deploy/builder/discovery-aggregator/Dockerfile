# The discovery aggregator for Railway: livepeer/node's livepeer-discovery in front of the
# chain's registrations and the public aggregates. Context is the pymthouse repository root.
# The Railway service's Dockerfile path stays this file.
# The binary is livepeer/node v1.0.13 (7fafb26d98e8d767645896ca5b585e8b33e89ee7), the commit the
# dev stack builds livepeer-discovery from. v1.0.13 raises the source read cap to 3 MiB
# (MaxBody), which the controlcenter aggregate's ~2.2 MB inventory needs.
# The image checks the commit out and builds it, so the build does not depend on the module proxy.
FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build
ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOENV=off GOWORK=off \
    GOFLAGS=-mod=readonly GOAMD64=v1 GOARM64=v8.0
ARG NODE_REPO=https://github.com/livepeer/node.git
ARG NODE_REF=7fafb26d98e8d767645896ca5b585e8b33e89ee7
WORKDIR /src
RUN git init \
    && git remote add origin "$NODE_REPO" \
    && git fetch --depth 1 origin "$NODE_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$NODE_REF"
RUN go mod download && go mod verify \
    && go build -trimpath -buildvcs=false -ldflags "-s -w" \
    -o /out/livepeer-discovery ./cmd/livepeer-discovery

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 65532 --home-dir /data lpd \
    && mkdir -p /data \
    && chown lpd:lpd /data
COPY --from=build /out/livepeer-discovery /usr/local/bin/livepeer-discovery
RUN chmod 755 /usr/local/bin/livepeer-discovery
USER lpd
WORKDIR /data
# [::] is Railway's private network. SplitHostPort accepts [::]:8939. node v1.0.13 requires the
# unsafe@ prefix for non-loopback binds. The sources are Railway service variables, so the image
# bakes no address; an empty Nodes list serves an empty inventory rather than failing.
ENV LIVEPEER_DISCOVERY_LISTEN=unsafe@[::]:8939 \
    LIVEPEER_DISCOVERY_REFRESH_INTERVAL=30s
EXPOSE 8939
ENTRYPOINT ["/usr/local/bin/livepeer-discovery"]
