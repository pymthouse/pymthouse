# livepeer/node's token-pricing fork, eliteprox/node feat/token-pricing 6fead6a (main through v1.0.13,
# plus the signer's per-payment audit log, livepeer/node#145). It adds the `tokens` payment unit: separate
# input and output token rates, signed by the signer and metered by the orchestrator (builder-core D88),
# signing through an external signer, and the TicketBroker funding routes. Until those land upstream the
# signer builds the fork; the dev stack still builds livepeer/node eee09c4 from docker/Dockerfile.
# external-signer holds the Turnkey key for it. This image adds the Railway entrypoint, which runs both.
# Context is the pymthouse repository root.
FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS external-signer
ARG EXTERNAL_SIGNER_REPO=https://github.com/eliteprox/external-signer.git
ARG EXTERNAL_SIGNER_REF=2d8baa298e0ced0bbce7aa779cccbca29b7bc8f6
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOENV=off GOWORK=off GOFLAGS=-mod=readonly
WORKDIR /src
RUN git init \
    && git remote add origin "$EXTERNAL_SIGNER_REPO" \
    && git fetch --depth 1 origin "$EXTERNAL_SIGNER_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$EXTERNAL_SIGNER_REF"
RUN go mod download && go mod verify
ARG TARGETOS
ARG TARGETARCH
RUN GOOS="${TARGETOS:-$(go env GOOS)}" GOARCH="${TARGETARCH:-$(go env GOARCH)}" \
    go build -trimpath -tags turnkey -ldflags="-s -w" -o /out/external-signer ./cmd/external-signer

FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build
ARG NODE_REPO=https://github.com/eliteprox/node.git
ARG NODE_REF=6fead6ac2dcbdf701610b5e44a39c2493620943c
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOENV=off GOWORK=off \
    GOFLAGS=-mod=readonly GOAMD64=v1 GOARM64=v8.0
WORKDIR /src
RUN git init \
    && git remote add origin "$NODE_REPO" \
    && git fetch --depth 1 origin "$NODE_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$NODE_REF"
RUN sha256sum go.mod go.sum > /tmp/modules.sha256 \
    && test "$(go env GOVERSION)" = go1.27.5 \
    && go mod download && go mod verify \
    && sha256sum -c /tmp/modules.sha256
ARG TARGETOS
ARG TARGETARCH
RUN version="v$(cat VERSION)-dev" \
    && GOOS="${TARGETOS:-$(go env GOOS)}" GOARCH="${TARGETARCH:-$(go env GOARCH)}" \
    go build -trimpath -buildvcs=false \
    -ldflags "-s -w -buildid= -X github.com/livepeer/node/cmd/version.Version=${version} -X github.com/livepeer/node/cmd/version.Commit=${NODE_REF}" \
    -o /out/livepeer-signer ./cmd/livepeer-signer \
    && sha256sum -c /tmp/modules.sha256 \
    && go version -m /out/livepeer-signer | grep -q 'CGO_ENABLED=0'

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/livepeer-signer /usr/local/bin/livepeer-signer
COPY --from=external-signer /out/external-signer /usr/local/bin/external-signer
COPY deploy/builder/signer/entrypoint.py deploy/builder/signer/sidecar.py /usr/local/bin/
# external-signer runs as its own user, so it cannot read the signer's secrets or volume.
RUN chmod 0755 /usr/local/bin/entrypoint.py \
    && useradd --system --no-create-home --shell /usr/sbin/nologin external-signer
EXPOSE 8937
ENTRYPOINT ["python3", "-u", "/usr/local/bin/entrypoint.py"]
