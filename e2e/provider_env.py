"""Dev mode's optional link to PymtHouse's real identity and metering providers.

`--pymthouse-env FILE` names a PymtHouse env file (a developer's own `.env`). Only the Turnkey and OpenMeter
settings are taken from it; everything else there (Stripe keys, the database, NextAuth, cron and M4
credentials) stays the harness's own, so a live Stripe key in that file never reaches the stack.
"""
from pathlib import Path

PREFIXES = ("TURNKEY_", "NEXT_PUBLIC_TURNKEY_", "OPENMETER_")
NAMES = ("NEXT_PUBLIC_ORGANIZATION_ID", "NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID")


def _parse(text):
    """The KEY=VALUE lines of a dotenv file: `export`, comments and one level of quotes are understood."""
    values = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.removeprefix("export ").partition("=")
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        values[key] = value
    return values


def provider_settings(path):
    """The Turnkey and OpenMeter settings in the env file at `path`, empty ones left out."""
    if not path:
        return {}
    source = Path(path).expanduser()
    if not source.is_file():
        raise RuntimeError(f"--pymthouse-env {source} is not a file")
    chosen = {key: value for key, value in _parse(source.read_text(encoding="utf-8")).items()
              if value and (key in NAMES or key.startswith(PREFIXES))}
    if any("'" in value or "\n" in value for value in chosen.values()):
        raise RuntimeError(f"{source}: a Turnkey or OpenMeter value holds a quote or newline")
    return chosen


def describe(settings):
    """Which providers the settings connect, for the dev summary (names only, never values)."""
    connected = []
    if settings.get("NEXT_PUBLIC_ORGANIZATION_ID") and settings.get("NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID"):
        connected.append("Turnkey sign-in")
    if settings.get("OPENMETER_URL") and settings.get("OPENMETER_API_KEY"):
        connected.append("OpenMeter (" + settings["OPENMETER_URL"] + ")")
    return connected
