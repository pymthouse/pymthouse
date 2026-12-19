#!/usr/bin/env python3
"""Start the platform worker as an inference gateway on Railway Postgres.

The gateway embeds the engine (pymthouse_engine/gateway.py), on the engine's own database
(pymthouse_engine/database.py). `migrate` is the pre-deploy command, as for the engine image.
"""

import asyncio
import contextlib
import os
import sys
from typing import TYPE_CHECKING

from pymthouse_engine.database import at_head, database_url, migrate

if TYPE_CHECKING:
    from livepeer_builder import EngineSettings

# How long open responses may go on after SIGTERM, as the gateway's own entry point allows. The rest
# are then cancelled, so the engine can still settle their jobs before the container is killed.
GRACEFUL_SHUTDOWN_SECONDS = 30


async def run(settings: "EngineSettings") -> None:
    import uvicorn

    from pymthouse_engine.gateway import gateway_app

    async with contextlib.AsyncExitStack() as stack:
        config = uvicorn.Config(
            gateway_app(settings, os.environ, stack),
            host="0.0.0.0",  # noqa: S104 - the container's listener; Railway routes to it
            port=int(os.environ.get("PORT", "8080")),
            timeout_graceful_shutdown=GRACEFUL_SHUTDOWN_SECONDS,
            log_config=None,
        )
        await uvicorn.Server(config).serve()


def main() -> None:
    # Railway may pass the pre-deploy command as the sole argument, or as a
    # full `python -u entrypoint.py migrate` invocation appended to ENTRYPOINT.
    if "migrate" in sys.argv[1:]:
        sys.exit(migrate())
    if sys.argv[1:] not in ([], ["serve"]):
        sys.exit("usage: entrypoint.py [serve|migrate]")
    from livepeer_builder import EngineSettings
    from livepeer_builder.runtime import configure_logging

    settings = EngineSettings.from_env().model_copy(update={"database_url": database_url()})
    # The engine's log format, as when the engine served alone (LPB_LOG_JSON).
    configure_logging(json_lines=settings.log_json)
    # LPB_AUTO_MIGRATE=false: refuse a database that is not at package head
    # rather than migrating from the process that is about to take traffic.
    if not settings.auto_migrate and not at_head():
        sys.exit(1)
    asyncio.run(run(settings))


if __name__ == "__main__":
    main()
