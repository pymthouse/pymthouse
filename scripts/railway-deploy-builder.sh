#!/usr/bin/env bash
# Deploy one builder-core stack service to the PymtHouse Railway project.
#
#   bash scripts/railway-deploy-builder.sh <batteries|signer|discovery|discovery-chain|clearinghouse|worker> <preview|production>
#
# batteries, signer, discovery (the aggregator) and discovery-chain (the on-chain source) build
# from this repository, at the manifest directory each service names in stack.json.
# clearinghouse and worker (the platform worker) build livepeer-builder-core at stack.json
# builderCore.ref (override with BUILDER_CORE_REF), with deploy/builder/engine copied in; LPB_ROLE
# on the service picks the role. Variables are set on the services, not here (deploy/builder/README.md).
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

REPO="$(jq -r '.builderCore.repo' "$STACK")"
REF="${BUILDER_CORE_REF:-$(jq -r '.builderCore.ref' "$STACK")}"
case "$REF" in
  *[!A-Za-z0-9._/-]*|-*|/*|*/|*..*) echo "BUILDER_CORE_REF is not a branch, tag or SHA" >&2; exit 1 ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git init -q "$WORK"
git -C "$WORK" remote add origin "https://github.com/$REPO.git"
git -C "$WORK" fetch --depth 1 -q origin "$REF"
git -C "$WORK" checkout -q --detach FETCH_HEAD
mkdir -p "$WORK/deploy/builder"
cp -a "$ROOT/deploy/builder/engine" "$WORK/deploy/builder/engine"
cp "$ROOT/deploy/builder/engine/railway.json" "$WORK/railway.json"

cd "$WORK"
echo "Deploying $SERVICE ($ENV) from $REPO@$(git rev-parse --short HEAD)"
# shellcheck disable=SC2086
railway_retry railway up -s "$SERVICE" $PE_FLAGS -d -m "deploy $SERVICE ($ENV) from $REPO@$REF"
