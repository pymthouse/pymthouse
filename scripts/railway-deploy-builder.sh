#!/usr/bin/env bash
# Deploy one builder-core stack service to the PymtHouse Railway project.
#
#   bash scripts/railway-deploy-builder.sh <batteries|signer|discovery|discovery-chain|clearinghouse|worker> <preview|production>
#
# batteries, signer, discovery (the aggregator) and discovery-chain (the on-chain source) build
# from this repository, at the manifest directory each service names in stack.json.
# clearinghouse builds livepeer-builder-core at stack.json builderCore.ref (override with
# BUILDER_CORE_REF), with deploy/builder/engine copied in. worker (the platform worker) builds the
# inference gateway at stack.json inferenceGateway.ref (override with INFERENCE_GATEWAY_REF), with
# PymtHouse's engine parts and deploy/builder/gateway copied in under pymthouse/; its builder-core is
# the commit the gateway's uv.lock names, which must be builderCore.ref.
# worker takes WORKER_IMAGE=engine to build the bare builder-core engine image instead (the
# clearinghouse's recipe, at builderCore.ref): the worker runs the engine's own routes at the root,
# with no inference gateway in front. The default (gateway) build is unchanged, so production
# deploys are unaffected; only the environment given here builds what this says.
# Variables are set on the services, not here (deploy/builder/README.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE="${1:?service required: batteries, signer, discovery, discovery-chain, clearinghouse or worker}"
ENV="${2:?environment required: preview or production}"

# shellcheck source=lib/railway-auth.sh
source "$ROOT/scripts/lib/railway-auth.sh"
railway_export_auth || exit 1
PE_FLAGS="$(railway_pe_flags "$ENV")"
STACK="$(railway_stack_json)"

case "$SERVICE" in
  batteries|signer|discovery|discovery-chain)
    # The manifest directory comes from stack.json, not the service name: the
    # aggregator's directory is deploy/builder/discovery-aggregator, not
    # deploy/builder/discovery.
    MANIFEST="$(jq -r --arg s "$SERVICE" '.services[$s].manifest // empty' "$STACK")"
    [[ -n "$MANIFEST" ]] || { echo "no manifest configured for $SERVICE in $STACK" >&2; exit 1; }
    [[ -f "$ROOT/$MANIFEST" ]] || { echo "configured manifest $MANIFEST for $SERVICE not found" >&2; exit 1; }
    exec bash "$ROOT/scripts/railway-deploy-from-manifest.sh" "$SERVICE" "$ENV" "${MANIFEST%/*}"
    ;;
  clearinghouse|worker) ;;
  *) echo "unknown builder service: $SERVICE" >&2; exit 1 ;;
esac

# A service may live in another Railway project (the platform worker runs in builder-worker).
SERVICE_PROJECT="$(jq -r --arg s "$SERVICE" '.services[$s].projectId // empty' "$STACK")"
if [[ -n "$SERVICE_PROJECT" ]]; then
  PE_FLAGS="-p $SERVICE_PROJECT -e $ENV"
fi

CORE_REF="$(jq -r '.builderCore.ref' "$STACK")"
WORKER_IMAGE="${WORKER_IMAGE:-gateway}"
case "$WORKER_IMAGE" in
  gateway|engine) ;;
  *) echo "WORKER_IMAGE must be gateway or engine, not $WORKER_IMAGE" >&2; exit 1 ;;
esac
if [[ "$SERVICE" == worker && "$WORKER_IMAGE" == engine ]]; then
  # The bare engine image, the clearinghouse's recipe: builder-core at builderCore.ref, with
  # deploy/builder/engine copied in. The engine serves the work routes itself; the gateway's V1
  # catalog and routes are not in this image.
  REPO="$(jq -r '.builderCore.repo' "$STACK")"
  REF="${BUILDER_CORE_REF:-$CORE_REF}"
elif [[ "$SERVICE" == worker ]]; then
  REPO="$(jq -r '.inferenceGateway.repo' "$STACK")"
  REF="${INFERENCE_GATEWAY_REF:-$(jq -r '.inferenceGateway.ref' "$STACK")}"
else
  REPO="$(jq -r '.builderCore.repo' "$STACK")"
  REF="${BUILDER_CORE_REF:-$CORE_REF}"
fi
case "$REF" in
  *[!A-Za-z0-9._/-]*|-*|/*|*/|*..*) echo "$SERVICE's ref is not a branch, tag or SHA" >&2; exit 1 ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git init -q "$WORK"
git -C "$WORK" remote add origin "https://github.com/$REPO.git"
git -C "$WORK" fetch --depth 1 -q origin "$REF"
git -C "$WORK" checkout -q --detach FETCH_HEAD
if [[ "$SERVICE" == worker && "$WORKER_IMAGE" == gateway ]]; then
  # One engine for the clearinghouse and the worker: they share the clearinghouse's contracts, and
  # the worker's database is migrated by the engine the gateway installs.
  grep -q "livepeer-builder-core?rev=[^#]*#$CORE_REF" "$WORK/uv.lock" || {
    echo "$REPO@$REF does not lock livepeer-builder-core at builderCore.ref $CORE_REF" >&2; exit 1
  }
  mkdir -p "$WORK/pymthouse/pymthouse_engine"
  cp "$ROOT"/deploy/builder/gateway/{Dockerfile,entrypoint.py,catalog.json} "$WORK/pymthouse/"
  cp "$ROOT"/deploy/builder/engine/pymthouse_engine/*.py "$WORK/pymthouse/pymthouse_engine/"
  cp "$ROOT/deploy/builder/gateway/railway.json" "$WORK/railway.json"
  # The gateway's .dockerignore admits only what its own Dockerfiles copy.
  printf '\n!pymthouse\n' >> "$WORK/.dockerignore"
else
  mkdir -p "$WORK/deploy/builder"
  cp -a "$ROOT/deploy/builder/engine" "$WORK/deploy/builder/engine"
  cp "$ROOT/deploy/builder/engine/railway.json" "$WORK/railway.json"
fi

cd "$WORK"
echo "Deploying $SERVICE ($ENV) from $REPO@$(git rev-parse --short HEAD)"
# shellcheck disable=SC2086
railway_retry railway up -s "$SERVICE" $PE_FLAGS -d -m "deploy $SERVICE ($ENV) from $REPO@$REF"
