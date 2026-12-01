"""Build and exercise a fresh, isolated Compose project. Requires Docker Compose v2, Git and Python 3.

`--dev` instead leaves the split stack running for a human, with real Stripe test-mode Checkout; see the
README's "Dev mode" and `python e2e/dev.py --help` for the commands against a running dev stack."""
import argparse
import os
import subprocess
import sys

import devmode
import project
import stages
from stripe_plane import StripeUnavailable


def launch(args):
    stack, ctx, directory = project.create(args.source, "pmth-e2e-")
    print("Local project " + stack.project, flush=True)
    try:
        project.start_core(stack, ctx, directory,
                           images=["delivery-worker"] if args.with_delivery_credit else [])
        stages.run_all(stack, ctx, args.with_delivery_credit)
    finally:
        if args.keep:
            print("Preserved run files in " + str(directory), flush=True)
        else:
            project.teardown(stack, directory)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keep", action="store_true", help="keep this project's containers and generated fixtures")
    parser.add_argument("--source", action="append", default=[], metavar="COMPONENT=DIR",
                        help="build a local worktree in place of one lockfile pin (dev mode also accepts "
                             "livepeer=DIR, which adds the tenant app)")
    parser.add_argument("--with-delivery-credit", action="store_true",
                        help="also run the failed-execution/failed-delivery credit-back stage, which needs an "
                             "M4 build with delivery credit (follow-on ELI-311); off by default")
    parser.add_argument("--dev", action="store_true",
                        help="start the stack for a human with real Stripe test mode and stay up until Ctrl-C")
    parser.add_argument("--livepeer-port", type=int, default=devmode.LIVEPEER_PORT, metavar="PORT",
                        help="with --dev: the host port for the livepeer app (default %(default)s); a resumed "
                             "project keeps the port it was started with")
    parser.add_argument("--pymthouse-env", metavar="FILE",
                        help="with --dev: take PymtHouse's Turnkey and OpenMeter settings (only those) from this "
                             "env file, e.g. your pymthouse checkout's .env; a resumed project re-reads it")
    parser.add_argument("--resume", nargs="?", const="", metavar="PROJECT",
                        help="with --dev: restart a dev project preserved with --keep (default: the latest)")
    parsed = parser.parse_args()
    try:
        if parsed.dev:
            devmode.run(parsed)
        elif parsed.resume is not None:
            parser.error("--resume needs --dev")
        else:
            if any(option.split("=", 1)[0] in project.UNPINNED for option in parsed.source):
                parser.error("livepeer is a dev-mode source")
            launch(parsed)
    except (ValueError, RuntimeError, AssertionError, subprocess.CalledProcessError, StripeUnavailable) as exc:
        sys.exit(str(exc))
