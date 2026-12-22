#!/usr/bin/env python3
"""Write the livepeer/node signer config and start livepeer-signer.

With TURNKEY_ORG_ID set, the signer signs through external-signer, which holds the
key of the Turnkey wallet account SIGNER_ETH_ADDR in its own memory (sidecar.py).
The key is never written to disk. Without Turnkey, SIGNER_ACCOUNT,
SIGNER_KEYSTORE_JSON and SIGNER_KEYSTORE_PASSWORD supply a keystore instead. The
account and RPC URL have no defaults.

With SIGNER_DISCOVERY_URL set, the signer also answers GET /discover-orchestrators
from that discovery service, for SDK clients that find runners through it.

SIGNER_MAX_INPUT_TOKEN_PRICE and SIGNER_MAX_OUTPUT_TOKEN_PRICE (USD per million
tokens) and SIGNER_MAX_TOKEN_PAYMENT (USD in one signed payment) are the ceilings
of a token-priced payment. They are set together or not at all; without them the
signer refuses every token payment.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

import sidecar

HEX_TOKEN = re.compile(r"^[0-9a-f]{64}$")
ACCOUNT = re.compile(r"^0x[0-9a-fA-F]{40}$")
DECIMAL = re.compile(r"^[0-9]+$")
USD = re.compile(r"^(0|[1-9][0-9]*)(\.[0-9]+)?$")
TOKEN_CEILINGS = (
    ("SIGNER_MAX_INPUT_TOKEN_PRICE", "MaxInputTokenPrice"),
    ("SIGNER_MAX_OUTPUT_TOKEN_PRICE", "MaxOutputTokenPrice"),
    ("SIGNER_MAX_TOKEN_PAYMENT", "MaxTokenPayment"),
)

SIGNER_BINARY = "/usr/local/bin/livepeer-signer"
SECRETS = Path("/run/secrets")
DEFAULT_MAX_HOURLY_PRICE = "1000000"
DEFAULT_MAX_FIXED_PRICE = "1000000"
DEFAULT_MAX_BATCH_EV = "100000000000000"
DEFAULT_MAX_TICKET_EV = "3000000000000"


def env_or(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


def token_ceiling_lines() -> list[str]:
    """The signer's token ceilings, all three or none, each a positive USD amount."""
    values = {name: os.environ.get(name, "").strip() for name, _ in TOKEN_CEILINGS}
    if not any(values.values()):
        return []
    lines = []
    for name, key in TOKEN_CEILINGS:
        value = values[name]
        if not value:
            sys.exit(f"{name} is required with the other token ceilings")
        if USD.fullmatch(value) is None or not any(c in "123456789" for c in value):
            sys.exit(f"{name} must be a positive decimal USD amount")
        lines.append(f'{key} = "{value}"')
    return lines


def require_token(name: str) -> str:
    value = os.environ.get(name, "")
    if HEX_TOKEN.fullmatch(value) is None:
        sys.exit(f"{name} must be 64 lowercase hex characters")
    return value


def http_url(name: str, value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or parsed.hostname is None:
        sys.exit(f"{name} must be an absolute http or https URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        sys.exit(f"{name} must not include credentials, a query, or a fragment")
    if '"' in value or "\n" in value:
        sys.exit(f"{name} contains characters that cannot be embedded in the config")
    return value


def require(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(f"{name} is required")
    return value


def write_secret(path: Path, contents: str) -> None:
    if contents.endswith("\n") or contents.endswith("\r"):
        sys.exit(f"{path.name} must not end with a newline")
    path.write_text(contents, encoding="utf-8")
    os.chmod(path, 0o600)


def account_from(name: str) -> str:
    account = require(name)
    if ACCOUNT.fullmatch(account) is None:
        sys.exit(f"{name} must be an 0x Ethereum address")
    return account


def turnkey_key() -> tuple[str, list[str]]:
    """The Turnkey wallet account and the settings that sign through external-signer."""
    require("TURNKEY_API_PUBLIC_KEY")
    require("TURNKEY_API_PRIVATE_KEY")
    return account_from("SIGNER_ETH_ADDR"), [f'ExternalSigner = "{sidecar.URL}"']


def keystore_key() -> tuple[str, list[str]]:
    """The account of a keystore given in the environment, and the settings that open it."""
    account = account_from("SIGNER_ACCOUNT")
    keystore_text = os.environ.get("SIGNER_KEYSTORE_JSON", "").strip()
    password = os.environ.get("SIGNER_KEYSTORE_PASSWORD", "")
    try:
        keystore = json.loads(keystore_text)
    except json.JSONDecodeError:
        sys.exit("the signer keystore is not valid JSON")
    if str(keystore.get("address", "")).lower() != account.lower().removeprefix("0x"):
        sys.exit("the keystore address does not match the signer account")
    if not password or "\n" in password or "\r" in password:
        sys.exit("the keystore password must be a single line")
    write_secret(SECRETS / "keystore.json", keystore_text)
    write_secret(SECRETS / "keystore-password", password)
    return account, [
        'KeystoreFile = "/run/secrets/keystore.json"',
        'KeystorePasswordFile = "/run/secrets/keystore-password"',
    ]


def main() -> None:
    os.umask(0o077)
    SECRETS.mkdir(mode=0o700, exist_ok=True)
    use_turnkey = bool(os.environ.get("TURNKEY_ORG_ID", "").strip())
    account, key_lines = turnkey_key() if use_turnkey else keystore_key()
    rpc_url = http_url("SIGNER_RPC_URL", require("SIGNER_RPC_URL"))
    hourly = env_or("SIGNER_MAX_HOURLY_PRICE", DEFAULT_MAX_HOURLY_PRICE)
    fixed = env_or("SIGNER_MAX_FIXED_PRICE", DEFAULT_MAX_FIXED_PRICE)
    ticket_ev = env_or("SIGNER_MAX_TICKET_EV", DEFAULT_MAX_TICKET_EV)
    batch_ev = env_or("SIGNER_MAX_BATCH_EV", DEFAULT_MAX_BATCH_EV)
    for name, value in (
        ("SIGNER_MAX_HOURLY_PRICE", hourly),
        ("SIGNER_MAX_FIXED_PRICE", fixed),
        ("SIGNER_MAX_TICKET_EV", ticket_ev),
        ("SIGNER_MAX_BATCH_EV", batch_ev),
    ):
        if DECIMAL.fullmatch(value) is None or value == "0":
            sys.exit(f"{name} must be a positive integer")

    batteries_host = os.environ.get("BATTERIES_PRIVATE_HOST", "").strip()
    if not batteries_host or "/" in batteries_host or ":" in batteries_host:
        sys.exit("BATTERIES_PRIVATE_HOST must be a hostname without a port")
    webhook = require_token("WEBHOOK_TOKEN")
    producer = require_token("KAFKA_PRODUCER_TOKEN")

    Path("/data/node").mkdir(parents=True, mode=0o700, exist_ok=True)
    write_secret(SECRETS / "rpc-url", rpc_url)
    write_secret(SECRETS / "webhook-url", f"http://{batteries_host}:8080/v1/signer/authorize")
    write_secret(SECRETS / "webhook-headers", f"Livepeer-Clearinghouse-Token:{webhook}")
    write_secret(SECRETS / "kafka-username", "producer")
    write_secret(SECRETS / "kafka-password", producer)

    # SDK clients find runners through the signer (GET /discover-orchestrators), so the
    # signer polls the same discovery service the clearinghouse reads. On Railway that is
    # a private address, which needs a destination grant (fc00::/7 covers its ULAs).
    discovery_url = os.environ.get("SIGNER_DISCOVERY_URL", "").strip()
    token_lines = token_ceiling_lines()
    funding_token = os.environ.get("SIGNER_FUNDING_TOKEN", "").strip()
    funding_lines: list[str] = []
    if funding_token:
        if "\n" in funding_token or "\r" in funding_token:
            sys.exit("SIGNER_FUNDING_TOKEN must be a single line")
        write_secret(SECRETS / "funding-token", funding_token)
        funding_lines = ['FundingTokenFile = "/run/secrets/funding-token"']
    discovery_lines: list[str] = []
    if discovery_url:
        http_url("SIGNER_DISCOVERY_URL", discovery_url)
        grants = [g.strip() for g in os.environ.get("SIGNER_DISCOVERY_GRANTS", "").split(",") if g.strip()]
        if any('"' in g or "\n" in g for g in grants):
            sys.exit("SIGNER_DISCOVERY_GRANTS cannot contain quotes or newlines")
        discovery_lines = [
            f'Orchestrators = ["{discovery_url}"]',
            "DiscoveryGrants = [" + ", ".join(f'"{g}"' for g in grants) + "]",
        ]
    config_path = Path("/etc/signer.toml")
    config_path.write_text(
        "\n".join(
            [
                # boa refuses a non-loopback bind unless the address carries this prefix.
                'Listen = "unsafe@[::]:8937"',
                'MetricsListen = "[::1]:8938"',
                'Network = "arbitrum-one-mainnet"',
                f'Account = "{account}"',
                'RPCURLFile = "/run/secrets/rpc-url"',
                *key_lines,
                f'MaxHourlyPrice = "{hourly}"',
                f'MaxFixedPrice = "{fixed}"',
                f'MaxTicketEV = "{ticket_ev}"',
                f'MaxBatchEV = "{batch_ev}"',
                *token_lines,
                'AuthWebhookFile = "/run/secrets/webhook-url"',
                'AuthWebhookHeadersFile = "/run/secrets/webhook-headers"',
                *funding_lines,
                *discovery_lines,
                "",
                "[Kafka]",
                f'Broker = "kafka://{batteries_host}:9092"',
                'Topic = "livepeer-signing"',
                'AuthMethod = "scram-sha-512"',
                'UsernameFile = "/run/secrets/kafka-username"',
                'PasswordFile = "/run/secrets/kafka-password"',
                'OutboxDB = "/data/signer-events.sqlite"',
                "",
            ]
        ),
        encoding="utf-8",
    )
    os.chmod(config_path, 0o600)
    print(f"signer account {account}", flush=True)  # noqa: T201
    if discovery_lines:
        print(f"signer discovery {discovery_url}", flush=True)  # noqa: T201
    # The outbox path is absolute. Migrate that file, not the default
    # events.sqlite under the data dir. Pre-deploy has no volume, so this runs
    # in the start container before livepeer-signer opens the outbox.
    migrate_config = SECRETS / "signer-migrate.toml"
    migrate_config.write_text(
        '[Kafka]\nOutboxDB = "/data/signer-events.sqlite"\n',
        encoding="utf-8",
    )
    os.chmod(migrate_config, 0o600)
    # The binary path is the image COPY destination. migrate_config is written above.
    migrated = subprocess.run(  # noqa: S603
        [
            SIGNER_BINARY,
            "migrate",
            "up",
            "--config",
            str(migrate_config),
        ],
        env=sidecar.split_env(os.environ)[1],
        check=False,
    )
    if migrated.returncode != 0:
        sys.exit(migrated.returncode)
    signer_command = [SIGNER_BINARY, "--data-dir", "/data/node", "--config", str(config_path)]
    if use_turnkey:
        sidecar.serve(account, signer_command)
    os.execv(SIGNER_BINARY, signer_command)  # noqa: S606


if __name__ == "__main__":
    main()
