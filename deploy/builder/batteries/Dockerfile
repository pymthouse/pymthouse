# Clearinghouse Batteries v0.0.3, the livepeer-builder-core pin (docs/references/upstream-baseline.md).
# https://github.com/livepeer/clearinghouse-batteries/commit/03bc9fb5e15b073e68986ec0261e68d7ecd9598b
# Fetch by SHA. Cloning main would build a later commit than the pin.
# v0.0.3's go.mod needs Go 1.27.3, and the golang image does not download a newer toolchain.
FROM golang:1.27.3-bookworm AS build
ARG BATTERIES_REPO=https://github.com/livepeer/clearinghouse-batteries.git
ARG BATTERIES_REF=03bc9fb5e15b073e68986ec0261e68d7ecd9598b
WORKDIR /src
RUN git init \
    && git remote add origin "$BATTERIES_REPO" \
    && git fetch --depth 1 origin "$BATTERIES_REF" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$BATTERIES_REF"
RUN go mod download
RUN CGO_ENABLED=1 go build -trimpath -o /out/clearinghouse ./cmd/clearinghouse

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/clearinghouse /usr/local/bin/clearinghouse
COPY deploy/builder/batteries/entrypoint.py /usr/local/bin/entrypoint.py
RUN chmod 0755 /usr/local/bin/entrypoint.py
EXPOSE 8080 8081 9092
ENTRYPOINT ["python3", "-u", "/usr/local/bin/entrypoint.py"]
