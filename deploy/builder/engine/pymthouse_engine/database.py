"""The engine's database on Railway Postgres, for whichever image starts the engine.

The engine's async SQLAlchemy engine requires postgresql+asyncpg://. Railway and other providers
hand out postgresql:// or postgres://, and some add libpq parameters asyncpg does not accept. This
rewrites the scheme, maps sslmode to asyncpg's ssl parameter, and drops channel_binding. The
password is left unchanged and is not logged. The rewritten URL is passed as a settings value to
the server and as an explicit environment to the `lpb` subprocesses; the process environment is
not changed.
"""

import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

ASYNCPG_SCHEME = "postgresql+asyncpg://"


def asyncpg_url(url: str) -> str:
    if url.startswith("postgres://"):
        url = "postgresql://" + url.removeprefix("postgres://")
    if url.startswith("postgresql://"):
        url = ASYNCPG_SCHEME + url.removeprefix("postgresql://")
    if not url.startswith(ASYNCPG_SCHEME):
        sys.exit("LPB_DATABASE_URL must be a postgresql URL")
    return _asyncpg_query(url)


def _asyncpg_query(url: str) -> str:
    parts = urlsplit(url)
    kept: list[tuple[str, str]] = []
    ssl: str | None = None
    saw_ssl = False
    for key, value in parse_qsl(parts.query, keep_blank_values=True):
        if key == "channel_binding":
            continue
        if key == "sslmode":
            if not saw_ssl:
                ssl = value
            continue
        if key == "ssl":
            saw_ssl = True
            ssl = value
            continue
        kept.append((key, value))
    if ssl is not None:
        kept.append(("ssl", ssl))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(kept), parts.fragment))


def database_url() -> str:
    raw = os.environ.get("LPB_DATABASE_URL", "")
    if not raw:
        sys.exit("LPB_DATABASE_URL is required")
    return asyncpg_url(raw)


def lpb(command: str) -> int:
    """Run the engine's own CLI, installed beside the interpreter in every image, on the database."""
    # `command` is only "migrate" or "revision", chosen by this file.
    env = {**os.environ, "LPB_DATABASE_URL": database_url()}
    cli = str(Path(sys.executable).with_name("lpb"))
    completed = subprocess.run([cli, command], check=False, env=env)  # noqa: S603
    return completed.returncode


def migrate() -> int:
    """Apply packaged migrations, then fail if the database is not at package head.

    Railway runs this as the pre-deploy command. A non-zero exit stops the
    deployment, so the previous engine keeps serving.

    A deploy migrates whichever database LPB_DATABASE_URL names. Both Railway
    environments name that environment's Railway Postgres service.
    """
    code = lpb("migrate")
    if code != 0:
        return code
    return lpb("revision")


def at_head() -> bool:
    """Whether the database is at the installed engine's head: what a process about to take traffic
    checks under LPB_AUTO_MIGRATE=false, rather than migrate itself."""
    return lpb("revision") == 0
