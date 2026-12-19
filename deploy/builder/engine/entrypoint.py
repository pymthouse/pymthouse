#!/usr/bin/env python3
"""Start the engine on Railway Postgres (pymthouse_engine/database.py).

A work engine with PYMTHOUSE_TOKEN_URL set also takes PymtHouse API keys, which it
exchanges for router tokens (pymthouse_engine/api_key_exchange.py).
"""

import asyncio
import contextlib
import os
import sys
from typing import TYPE_CHECKING

from pymthouse_engine.database import at_head, database_url, migrate

if TYPE_CHECKING:
    from livepeer_builder import EngineSettings


async def run(settings: "EngineSettings") -> None:
    from livepeer_builder.http import serve

    from pymthouse_engine.qwen_profiles import extend_qwen_profiles, with_qwen_profiles
    from pymthouse_engine.supply import engine_supply

    settings = with_qwen_profiles(settings)
    async with contextlib.AsyncExitStack() as stack:
        await serve(settings, supply=engine_supply(settings, os.environ, stack), extend=extend_qwen_profiles)


def main() -> None:
    # Railway may pass the pre-deploy command as the sole argument, or as a
    # full `python3 -u entrypoint.py migrate` invocation appended to ENTRYPOINT.
    if "migrate" in sys.argv[1:]:
        sys.exit(migrate())
    if sys.argv[1:] not in ([], ["serve"]):
        sys.exit("usage: entrypoint.py [serve|migrate]")
    from livepeer_builder import EngineSettings

    settings = EngineSettings.from_env().model_copy(update={"database_url": database_url()})
    # LPB_AUTO_MIGRATE=false: refuse a database that is not at package head
    # rather than migrating from the process that is about to take traffic.
    if not settings.auto_migrate and not at_head():
        sys.exit(1)
    asyncio.run(run(settings))


if __name__ == "__main__":
    main()
