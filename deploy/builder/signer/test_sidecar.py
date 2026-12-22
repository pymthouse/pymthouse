"""Run with `python3 -m unittest` in this directory."""

import os
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest import mock

import entrypoint

HERE = Path(__file__).parent


def script(body: str) -> list[str]:
    return [sys.executable, "-c", textwrap.dedent(body)]


class SidecarTest(unittest.TestCase):
    """Drives sidecar.run in its own process, as the entrypoint does in the image."""

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.log = Path(folder.name) / "log"
        self.log.touch()
        # A port nothing else on the machine uses, chosen by the kernel.
        with socket.create_server(("127.0.0.1", 0)) as probe:
            self.port = probe.getsockname()[1]

    def listening(self, then: str) -> list[str]:
        return script(f"""
            import os, signal, socket, sys, time
            log = open({str(self.log)!r}, "a", buffering=1)
            def stop(*_):
                log.write("sidecar stopped\\n"); sys.exit(0)
            signal.signal(signal.SIGTERM, stop)
            log.write("sidecar env " + ",".join(sorted(n for n in os.environ if "KEY" in n or "TOKEN" in n)) + "\\n")
            server = socket.create_server(("127.0.0.1", {self.port}))
            {then}
        """)

    def signer(self, then: str) -> list[str]:
        return script(f"""
            import os, signal, sys, time
            log = open({str(self.log)!r}, "a", buffering=1)
            def stop(*_):
                time.sleep(0.3); log.write("signer stopped\\n"); sys.exit(0)
            signal.signal(signal.SIGTERM, stop)
            log.write("signer env " + ",".join(sorted(n for n in os.environ if "KEY" in n or "TOKEN" in n)) + "\\n")
            {then}
        """)

    def start(self, sidecar_command: list[str], signer_command: list[str]) -> subprocess.Popen[bytes]:
        process = subprocess.Popen(  # noqa: S603
            script(f"""
                import os, sys
                import sidecar
                sidecar.PORT = {self.port}
                sys.exit(sidecar.run({sidecar_command!r}, {signer_command!r}, os.environ, user=None))
            """),
            cwd=HERE,
            stderr=subprocess.DEVNULL,
            env={
                "PYTHONDONTWRITEBYTECODE": "1",
                "TURNKEY_API_PRIVATE_KEY": "secret",
                "KAFKA_PRODUCER_TOKEN": "secret",
            },
        )
        self.addCleanup(lambda: process.poll() is None and process.kill())
        return process

    def wait_for(self, text: str) -> None:
        deadline = time.monotonic() + 10
        while text not in self.log.read_text():
            self.assertLess(time.monotonic(), deadline, f"never saw {text!r}")
            time.sleep(0.05)

    def test_only_the_sidecar_gets_turnkey_credentials(self) -> None:
        process = self.start(self.listening("time.sleep(60)"), self.signer("sys.exit(7)"))
        self.assertEqual(process.wait(20), 7, "the signer's exit code is passed on")
        lines = self.log.read_text().splitlines()
        self.assertIn("sidecar env TURNKEY_API_PRIVATE_KEY", lines)
        self.assertIn("signer env KAFKA_PRODUCER_TOKEN", lines)
        self.assertEqual(lines[-1], "sidecar stopped")

    def test_stopping_lets_the_signer_finish_first(self) -> None:
        process = self.start(self.listening("time.sleep(60)"), self.signer("time.sleep(60)"))
        self.wait_for("signer env")
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(20), 128 + signal.SIGTERM)
        self.assertEqual(self.log.read_text().splitlines()[-2:], ["signer stopped", "sidecar stopped"])

    def test_signer_stops_when_the_sidecar_dies(self) -> None:
        process = self.start(self.listening("time.sleep(2); sys.exit(0)"), self.signer("time.sleep(60)"))
        self.assertEqual(process.wait(20), 1)
        self.assertIn("signer stopped", self.log.read_text())

    def test_signer_never_starts_when_the_sidecar_fails(self) -> None:
        process = self.start(script("raise SystemExit(3)"), self.signer("pass"))
        self.assertNotEqual(process.wait(20), 0)
        self.assertNotIn("signer env", self.log.read_text())


class EntrypointKeyTest(unittest.TestCase):
    def test_turnkey_needs_an_account(self) -> None:
        env = {"TURNKEY_API_PUBLIC_KEY": "public", "TURNKEY_API_PRIVATE_KEY": "private"}
        with mock.patch.dict(os.environ, env, clear=True), self.assertRaisesRegex(SystemExit, "SIGNER_ETH_ADDR"):
            entrypoint.turnkey_key()
        account = "0x" + "1" * 40
        with mock.patch.dict(os.environ, {**env, "SIGNER_ETH_ADDR": account}, clear=True):
            self.assertEqual(entrypoint.turnkey_key(), (account, ['ExternalSigner = "http://127.0.0.1:8550"']))


if __name__ == "__main__":
    unittest.main()
