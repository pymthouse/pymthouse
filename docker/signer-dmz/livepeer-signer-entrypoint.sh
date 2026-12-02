#!/bin/sh
# Startup for the go-livepeer-only signer image (Dockerfile.signer).
# Exec form so the livepeer process is PID 1 and receives container signals.
set -eu

if [ ! -f /data/.eth-password ]; then
  echo "" > /data/.eth-password
fi

ARGS="-remoteSigner -network=$SIGNER_NETWORK -httpAddr=0.0.0.0:$SIGNER_PORT -cliAddr=0.0.0.0:4935 -ethUrl=$ETH_RPC_URL -ethPassword=/data/.eth-password -datadir=/data -v=99"
if [ -n "${SIGNER_ETH_ADDR:-}" ]; then
  ARGS="$ARGS -ethAcctAddr=$SIGNER_ETH_ADDR"
fi
if [ "$SIGNER_REMOTE_DISCOVERY" = "1" ] || [ "$SIGNER_REMOTE_DISCOVERY" = "true" ]; then
  ARGS="$ARGS -remoteDiscovery=true"
  [ -n "${ORCH_WEBHOOK_URL:-}" ] && ARGS="$ARGS -orchWebhookUrl=$ORCH_WEBHOOK_URL"
  [ -n "${LIVE_AI_CAP_REPORT_INTERVAL:-}" ] && ARGS="$ARGS -liveAICapReportInterval=$LIVE_AI_CAP_REPORT_INTERVAL"
fi
_byoc="${BYOC_PER_CAP_PRICING:-0}"
if [ "$_byoc" = "1" ] || [ "$_byoc" = "true" ]; then
  ARGS="$ARGS -byocPerCapPricing=true"
fi
# Word-splitting on ARGS is intentional: each flag is one argument.
# shellcheck disable=SC2086
exec /usr/local/bin/livepeer $ARGS
