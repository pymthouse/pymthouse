"""Run livepeer-signer beside external-signer, the process that holds its Turnkey key.

external-signer exports the wallet account into its own memory, signs tickets with
it, and has Turnkey sign transactions. It runs under its own user, and it is the
only child given the Turnkey credentials.
"""

import ctypes
import os
import signal
import socket
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence

BINARY = "/usr/local/bin/external-signer"
USER = "external-signer"
HOST, PORT = "127.0.0.1", 8550
URL = f"http://{HOST}:{PORT}"
# external-signer gives its own startup, which includes the export, 30 seconds.
STARTUP_TIMEOUT_S = 40
STOP_TIMEOUT_S = 30
PR_SET_DUMPABLE = 4


def command(account: str) -> list[str]:
    return [
        BINARY,
        "-backend=turnkey",
        "-turnkeyMessageSigning=memory",
        f"-addr={HOST}:{PORT}",
        "-chainID=42161",
        f"-ethAcctAddr={account}",
    ]


def split_env(env: Mapping[str, str]) -> tuple[dict[str, str], dict[str, str]]:
    """The sidecar's environment (Turnkey only) and everyone else's (no Turnkey)."""
    turnkey = {name: value for name, value in env.items() if name.startswith("TURNKEY_")}
    rest = {name: value for name, value in env.items() if name not in turnkey}
    return turnkey, rest


def hide_environment() -> None:
    """Stop other processes reading the Turnkey credentials from /proc/<pid>/environ."""
    if ctypes.CDLL(None, use_errno=True).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        sys.exit("cannot protect the Turnkey credentials: prctl failed")


def wait_until_listening(sidecar: subprocess.Popen[bytes]) -> None:
    """The sidecar opens its port only once it holds the key."""
    deadline = time.monotonic() + STARTUP_TIMEOUT_S
    while time.monotonic() < deadline:
        if sidecar.poll() is not None:
            sys.exit(f"external-signer stopped during startup (exit code {sidecar.returncode})")
        try:
            socket.create_connection((HOST, PORT), timeout=1).close()
        except OSError:
            time.sleep(0.2)
        else:
            return
    sys.exit("external-signer did not start in time")


def stop(process: subprocess.Popen[bytes]) -> int:
    process.terminate()
    try:
        return process.wait(STOP_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        process.kill()
        return process.wait()


def run(
    sidecar_command: Sequence[str], signer_command: Sequence[str], env: Mapping[str, str], user: str | None = USER
) -> int:
    """Run both until either one exits or this process is told to stop.

    The signer always stops first, so a payment it is finishing can still be signed.
    Returns the signer's exit code, or 1 if the sidecar went away underneath it.
    """
    turnkey_env, signer_env = split_env(env)
    hide_environment()
    # PID 1 ignores signals it has no handler for.
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda signum, _frame: sys.exit(128 + signum))

    running: list[subprocess.Popen[bytes]] = []
    try:
        sidecar = subprocess.Popen(  # noqa: S603
            sidecar_command, env=turnkey_env, user=user, group=user, extra_groups=[] if user else None
        )
        running.append(sidecar)
        wait_until_listening(sidecar)
        signer = subprocess.Popen(signer_command, env=signer_env)  # noqa: S603
        running.append(signer)
        while True:
            if signer.poll() is not None:
                return signer.returncode
            if sidecar.poll() is not None:
                print(f"external-signer stopped (exit code {sidecar.returncode})", file=sys.stderr, flush=True)  # noqa: T201
                return 1
            time.sleep(0.5)
    finally:
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, signal.SIG_IGN)
        for process in reversed(running):
            stop(process)


def serve(account: str, signer_command: Sequence[str]) -> None:
    sys.exit(run(command(account), signer_command, os.environ))
