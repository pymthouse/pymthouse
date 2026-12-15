# livepeer/node's token-pricing fork, eliteprox/node feat/token-pricing 51de547 (main through v1.0.13,
# plus the signer's per-payment audit log, livepeer/node#145). It adds the `tokens` payment unit: separate input and output token rates, signed by the signer and
# metered by the orchestrator (builder-core D88). Until that lands upstream the signer builds the fork;
# the dev stack still builds livepeer/node eee09c4 from docker/Dockerfile.
# This image adds the Railway entrypoint and PymtHouse's Turnkey key bootstrap
# (docker/signer-dmz/turnkey-bootstrap). Context is the pymthouse repository root.
FROM golang:1.26.10-bookworm AS turnkey-bootstrap
WORKDIR /src
COPY docker/signer-dmz/turnkey-bootstrap/go.mod docker/signer-dmz/turnkey-bootstrap/go.sum ./
RUN go mod download
COPY docker/signer-dmz/turnkey-bootstrap/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/signer-turnkey-bootstrap .

FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build
ARG NODE_REPO=https://github.com/eliteprox/node.git
ARG NODE_REF=51de5476b639b73978c601d6e973360bf482d2ed
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOENV=off GOWORK=off \
    GOFLAGS=-mod=readonly GOAMD64=v1 GOARM64=v8.0
WORKDIR /src
# TicketBroker funding routes, until NODE_REF contains them. Drop this patch
# when the pin moves to a node commit that already has signer/funding.go.
COPY deploy/builder/signer/node-funding.patch /tmp/node-funding.patch
RUN git init \
    && git remote add origin "$NODE_REPO" \
    && git fetch --depth 1 origin "$NODE_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$NODE_REF" \
    && git apply /tmp/node-funding.patch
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
COPY --from=turnkey-bootstrap /out/signer-turnkey-bootstrap /usr/local/bin/signer-turnkey-bootstrap
COPY deploy/builder/signer/entrypoint.py /usr/local/bin/entrypoint.py
RUN chmod 0755 /usr/local/bin/entrypoint.py
EXPOSE 8937
ENTRYPOINT ["python3", "-u", "/usr/local/bin/entrypoint.py"]
