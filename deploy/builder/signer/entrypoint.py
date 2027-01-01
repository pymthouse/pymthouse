#!/usr/bin/env python3
"""Write the livepeer/node signer config and start livepeer-signer.

The signing key comes from PymtHouse's Turnkey wallet when TURNKEY_ORG_ID is
set: signer-turnkey-bootstrap exports the wallet account into a throwaway
keystore under /run (never the volume), encrypted with a password made for
this start. Without Turnkey, SIGNER_KEYSTORE_JSON and SIGNER_KEYSTORE_PASSWORD
supply it. The account and RPC URL have no defaults.

With SIGNER_DISCOVERY_URL set, the signer also answers GET /discover-orchestrators
from that discovery service, for SDK clients that find runners through it.

SIGNER_MAX_INPUT_TOKEN_PRICE and SIGNER_MAX_OUTPUT_TOKEN_PRICE (USD per million
tokens) and SIGNER_MAX_TOKEN_PAYMENT (USD in one signed payment) are the ceilings
of a token-priced payment. They are set together or not at all; without them the
signer refuses every token payment.

SIGNER_NETWORK names the payment network (default: Arbitrum One). Another network
also takes SIGNER_CHAIN_ID and SIGNER_CONTROLLER_ADDRESS. SIGNER_WEI_PER_USD fixes
the units per USD; it changes what the EV limits count, so it is refused unless
SIGNER_MAX_TICKET_EV and SIGNER_MAX_BATCH_EV are set beside it.
"""

import json
import os
import re
import secrets as tokens
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

HEX_TOKEN = re.compile(r"^[0-9a-f]{64}$")
ACCOUNT = re.compile(r"^0x[0-9a-fA-F]{40}$")
DECIMAL = re.compile(r"^[0-9]+$")
USD = re.compile(r"^(0|[1-9][0-9]*)(\.[0-9]+)?$")
NETWORK = re.compile(r"^[a-z0-9][a-z0-9-]*$")
TOKEN_CEILINGS = (
    ("SIGNER_MAX_INPUT_TOKEN_PRICE", "MaxInputTokenPrice"),
    ("SIGNER_MAX_OUTPUT_TOKEN_PRICE", "MaxOutputTokenPrice"),
    ("SIGNER_MAX_TOKEN_PAYMENT", "MaxTokenPayment"),
)

TURNKEY_DIR = Path("/run/signer-key")
DEFAULT_MAX_HOURLY_PRICE = "1000000"
DEFAULT_MAX_FIXED_PRICE = "1000000"
DEFAULT_MAX_BATCH_EV = "100000000000000"
DEFAULT_MAX_TICKET_EV = "3000000000000"
DEFAULT_NETWORK = "arbitrum-one-mainnet"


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


def positive_integer(name: str, value: str) -> str:
    if DECIMAL.fullmatch(value) is None or not value.strip("0"):
        sys.exit(f"{name} must be a positive integer")
    return value


def network_lines() -> list[str]:
    """The payment network: its name and, when set, chain id, Controller and units per USD."""
    network = env_or("SIGNER_NETWORK", DEFAULT_NETWORK)
    if NETWORK.fullmatch(network) is None:
        sys.exit("SIGNER_NETWORK must be lowercase letters, digits and hyphens")
    lines = [f'Network = "{network}"']
    chain_id = os.environ.get("SIGNER_CHAIN_ID", "").strip()
    if chain_id:
        lines.append(f"ChainID = {int(positive_integer('SIGNER_CHAIN_ID', chain_id))}")
    controller = os.environ.get("SIGNER_CONTROLLER_ADDRESS", "").strip()
    if controller:
        if ACCOUNT.fullmatch(controller) is None:
            sys.exit("SIGNER_CONTROLLER_ADDRESS must be an 0x Ethereum address")
        lines.append(f'Controller = "{controller}"')
    wei_per_usd = os.environ.get("SIGNER_WEI_PER_USD", "").strip()
    if wei_per_usd:
        # The default EV limits are wei of ETH. In other units they cap nothing.
        for name in ("SIGNER_MAX_TICKET_EV", "SIGNER_MAX_BATCH_EV"):
            if not os.environ.get(name, "").strip():
                sys.exit(f"{name} is required with SIGNER_WEI_PER_USD")
        lines.append(f'WeiPerUSD = "{positive_integer("SIGNER_WEI_PER_USD", wei_per_usd)}"')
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


def turnkey_keystore() -> tuple[str, str, str]:
    """Export the Turnkey wallet account into a throwaway keystore.

    Returns (account, keystore JSON, password). SIGNER_ETH_ADDR picks the
    account; without it the bootstrap uses the wallet's first account.
    """
    password = tokens.token_hex(32)
    TURNKEY_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = {
        **os.environ,
        "SIGNER_ETH_KEYSTORE_PASSWORD": password,
        "SIGNER_DATADIR": str(TURNKEY_DIR),
        "SIGNER_ADDRESS_OUT": str(TURNKEY_DIR / "address"),
    }
    done = subprocess.run(["/usr/local/bin/signer-turnkey-bootstrap"], env=env, check=False)  # noqa: S603
    if done.returncode != 0:
        sys.exit("signer-turnkey-bootstrap failed")
    account = (TURNKEY_DIR / "address").read_text(encoding="utf-8").strip()
    files = sorted((TURNKEY_DIR / "keystore").glob("UTC--*"))
    if len(files) != 1:
        sys.exit(f"expected one Turnkey keystore, found {len(files)}")
    keystore = files[0].read_text(encoding="utf-8").strip()
    for leftover in (*files, TURNKEY_DIR / ".eth-password", TURNKEY_DIR / "address"):
        leftover.unlink(missing_ok=True)
    return account, keystore, password


def env_keystore() -> tuple[str, str, str]:
    """The keystore and password from SIGNER_KEYSTORE_JSON / SIGNER_KEYSTORE_PASSWORD."""
    return (
        require("SIGNER_ACCOUNT"),
        os.environ.get("SIGNER_KEYSTORE_JSON", "").strip(),
        os.environ.get("SIGNER_KEYSTORE_PASSWORD", ""),
    )


def write_secret(path: Path, contents: str) -> None:
    if contents.endswith("\n") or contents.endswith("\r"):
        sys.exit(f"{path.name} must not end with a newline")
    path.write_text(contents, encoding="utf-8")
    os.chmod(path, 0o600)


def main() -> None:
    os.umask(0o077)
    account, keystore_text, password = (
        turnkey_keystore() if os.environ.get("TURNKEY_ORG_ID", "").strip() else env_keystore()
    )
    if ACCOUNT.fullmatch(account) is None:
        sys.exit("the signer account must be an 0x Ethereum address")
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

    try:
        keystore = json.loads(keystore_text)
    except json.JSONDecodeError:
        sys.exit("the signer keystore is not valid JSON")
    address = str(keystore.get("address", "")).lower()
    if address != account.lower().removeprefix("0x"):
        sys.exit("the keystore address does not match the signer account")
    if not password or "\n" in password or "\r" in password:
        sys.exit("the keystore password must be a single line")

    secrets = Path("/run/secrets")
    secrets.mkdir(mode=0o700, exist_ok=True)
    Path("/data/node").mkdir(parents=True, mode=0o700, exist_ok=True)
    write_secret(secrets / "keystore.json", keystore_text)
    write_secret(secrets / "keystore-password", password)
    write_secret(secrets / "rpc-url", rpc_url)
    write_secret(secrets / "webhook-url", f"http://{batteries_host}:8080/v1/signer/authorize")
    write_secret(secrets / "webhook-headers", f"Livepeer-Clearinghouse-Token:{webhook}")
    write_secret(secrets / "kafka-username", "producer")
    write_secret(secrets / "kafka-password", producer)

    # SDK clients find runners through the signer (GET /discover-orchestrators), so the
    # signer polls the same discovery service the clearinghouse reads. On Railway that is
    # a private address, which needs a destination grant (fc00::/7 covers its ULAs).
    discovery_url = os.environ.get("SIGNER_DISCOVERY_URL", "").strip()
    token_lines = token_ceiling_lines()
    chain_lines = network_lines()
    funding_token = os.environ.get("SIGNER_FUNDING_TOKEN", "").strip()
    funding_lines: list[str] = []
    if funding_token:
        if "\n" in funding_token or "\r" in funding_token:
            sys.exit("SIGNER_FUNDING_TOKEN must be a single line")
        write_secret(secrets / "funding-token", funding_token)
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
                *chain_lines,
                f'Account = "{account}"',
                'RPCURLFile = "/run/secrets/rpc-url"',
                'KeystoreFile = "/run/secrets/keystore.json"',
                'KeystorePasswordFile = "/run/secrets/keystore-password"',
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
    migrate_config = secrets / "signer-migrate.toml"
    migrate_config.write_text(
        '[Kafka]\nOutboxDB = "/data/signer-events.sqlite"\n',
        encoding="utf-8",
    )
    os.chmod(migrate_config, 0o600)
    # The binary path is the image COPY destination. migrate_config is written above.
    migrated = subprocess.run(  # noqa: S603
        [
            "/usr/local/bin/livepeer-signer",
            "migrate",
            "up",
            "--config",
            str(migrate_config),
        ],
        check=False,
    )
    if migrated.returncode != 0:
        sys.exit(migrated.returncode)
    os.execv(  # noqa: S606
        "/usr/local/bin/livepeer-signer",
        [
            "/usr/local/bin/livepeer-signer",
            "--data-dir",
            "/data/node",
            "--config",
            str(config_path),
        ],
    )


if __name__ == "__main__":
    main()
