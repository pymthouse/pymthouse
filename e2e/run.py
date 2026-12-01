"""Build and exercise a fresh, isolated Compose project. Requires Docker Compose v2, Git and Python 3."""
import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
from pathlib import Path

import credentials
import stages
from stack import Context, Stack, run_process

HERE = Path(__file__).resolve().parent
LOCAL = HERE / ".local"
CORE_SERVICES = ("batteries", "kafka-tls", "geth", "m4", "postgres", "redis", "redpanda", "openmeter",
                 "producer", "stripefake")


def source_paths(overrides):
    result = {}
    pins = json.loads((HERE / "sources.json").read_text())
    if set(overrides) - pins.keys():
        raise ValueError("Unknown component in --source")
    for name, (repo, revision) in pins.items():
        if name in overrides:
            path = Path(overrides[name]).resolve(strict=True)
        else:
            path = LOCAL / "sources" / name / revision
            if not (path / ".git").exists():
                path.mkdir(parents=True, exist_ok=True)
                run_process(["git", "init", "--quiet", str(path)])
            probe = subprocess.run(["git", "-C", str(path), "rev-parse", "--verify", "HEAD"],
                                   text=True, capture_output=True)
            if probe.stdout.strip() != revision:
                run_process(["git", "-C", str(path), "fetch", "--quiet", "--depth=1",
                             "https://github.com/" + repo + ".git", revision])
                run_process(["git", "-C", str(path), "-c", "advice.detachedHead=false",
                             "checkout", "--quiet", "--detach", "FETCH_HEAD"])
        actual = subprocess.check_output(["git", "-C", str(path), "rev-parse", "HEAD"], text=True).strip()
        if name not in overrides:
            if actual != revision or subprocess.check_output(
                ["git", "-C", str(path), "status", "--porcelain"], text=True
            ).strip():
                raise RuntimeError(f"{name} source cache differs from the pinned commit")
        result[name.upper() + "_SRC"] = path.as_posix()
        result[name.upper() + "_TAG"] = actual[:12]
    return result


def launch(args):
    overrides = dict(option.split("=", 1) for option in args.source)
    variables = source_paths(overrides)
    project = "pmth-e2e-" + secrets.token_hex(5)
    directory = LOCAL / project
    directory.mkdir(mode=0o700, parents=True)
    ctx = Context(directory / "context.json", credentials.generate(directory))
    env = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    env.update(variables, HARNESS_DIR=HERE.as_posix(), RUN_DIR=directory.as_posix(), COMPOSE_DISABLE_ENV_FILE="1")
    credentials.env_file(directory / "compose.env", {**variables, "HARNESS_DIR": HERE.as_posix(),
                                                     "RUN_DIR": directory.as_posix()})
    # Never inherit app/service credentials. Compose interpolates only the explicit paths and tags.
    stack = Stack(project, env)

    print("Local project " + project, flush=True)
    try:
        stack.compose("config", "--quiet")
        images = ["fixture", "builder", "worker", "m4", "batteries"]
        stack.compose("build", *images, *(["delivery-worker"] if args.with_delivery_credit else []))
        run_process(["docker", "run", "--rm", "--network", "none", "-v", str(directory) + ":/out",
                     "pymthouse-e2e/fixture:local", "openssl", "req", "-x509", "-newkey", "rsa:2048",
                     "-nodes", "-days", "2", "-subj", "/CN=batteries", "-addext",
                     "subjectAltName=DNS:batteries", "-keyout", "/out/tls.key", "-out", "/out/ca.crt"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.compose("up", "-d", "--wait", "--wait-timeout", "150", *CORE_SERVICES)
        stack.compose("run", "--rm", "--no-deps", "-T", "topics")
        # M4 reveals the admin token once; keep it only in the run directory.
        ctx.merge({"admin": json.loads(stack.compose("exec", "-T", "m4", "lpb", "bootstrap-admin",
                                                     capture=True))["token"]})
        stages.run_all(stack, ctx, args.with_delivery_credit)
    finally:
        if args.keep:
            print("Preserved run files in " + str(directory), flush=True)
        else:
            stack.compose("down", "--volumes", "--remove-orphans")
            # This directory was allocated with a fresh random name by this invocation.
            shutil.rmtree(directory)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keep", action="store_true", help="keep this project's containers and generated fixtures")
    parser.add_argument("--source", action="append", default=[], metavar="COMPONENT=DIR",
                        help="build a local worktree in place of one lockfile pin")
    parser.add_argument("--with-delivery-credit", action="store_true",
                        help="also run the failed-execution/failed-delivery credit-back stage, which needs an "
                             "M4 build with delivery credit (follow-on ELI-311); off by default")
    try:
        launch(parser.parse_args())
    except (ValueError, RuntimeError, AssertionError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
