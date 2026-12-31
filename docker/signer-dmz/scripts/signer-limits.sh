# shellcheck shell=sh
# Interim: for the go-livepeer signer until docker/signer-dmz is removed. The livepeer/node signer reads the same
# variable in deploy/builder/signer/entrypoint.py.
#
# go-livepeer flags that bound what the signer will sign. Sourced by both signer entrypoints.

# Prints the limit flags, or fails with a message when a value is not usable. Callers must refuse to start on
# failure: a mistyped limit must never mean no limit.
signer_limit_args() {
  if [ -z "${SIGNER_DEPOSIT_MULTIPLIER:-}" ]; then
    echo "entrypoint: SIGNER_DEPOSIT_MULTIPLIER is unset; go-livepeer's default ticket face value limit applies" >&2
    return 0
  fi
  case "$SIGNER_DEPOSIT_MULTIPLIER" in
    0* | *[!0-9]* | ??????????*)
      echo "entrypoint: SIGNER_DEPOSIT_MULTIPLIER must be a whole number from 1 to 999999999" >&2
      return 1
      ;;
  esac
  printf '%s\n' "-depositMultiplier=${SIGNER_DEPOSIT_MULTIPLIER}"
}
