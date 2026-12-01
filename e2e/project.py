"""One Compose project's lifecycle, shared by test mode and dev mode: source checkouts, the run directory
and its credentials, bringing up the core services, re-attaching to a preserved run, and teardown."""
import json
import os
import secrets
import shutil
import subprocess
from pathlib import Path

import credentials
from stack import Context, Stack, run_process

HERE = Path(__file__).resolve().parent
LOCAL = HERE / ".local"
CORE_SERVICES = ("batteries", "kafka-tls", "geth", "m4", "postgres", "redis", "redpanda", "openmeter",
                 "producer", "stripefake")
CORE_IMAGES = ("fixture", "builder", "worker", "m4", "batteries")
# Components with no lockfile pin: built only from a `--source` checkout, by the modes that use them.
UNPINNED = ("livepeer",)


def _git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()


def source_paths(overrides):
    result = {}
    pins = json.loads((HERE / "sources.json").read_text())
    if set(overrides) - pins.keys() - set(UNPINNED):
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
        actual = _git(path, "rev-parse", "HEAD")
        if name not in overrides:
            if actual != revision or _git(path, "status", "--porcelain"):
                raise RuntimeError(f"{name} source cache differs from the pinned commit")
        result[name.upper() + "_SRC"] = path.as_posix()
        result[name.upper() + "_TAG"] = actual[:12]
    for name in UNPINNED:
        if name in overrides:
            path = Path(overrides[name]).resolve(strict=True)
            result[name.upper() + "_SRC"] = path.as_posix()
            result[name.upper() + "_TAG"] = _git(path, "rev-parse", "HEAD")[:12]
    return result


def _compose_env(variables):
    # Never inherit app/service credentials. Compose interpolates only the explicit paths and tags.
    env = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    env.update(variables, COMPOSE_DISABLE_ENV_FILE="1")
    return env


def create(sources, prefix, files=("compose.yaml",), profiles=(), settings=None):
    """A new project with a fresh random name and run directory. `settings` are extra Compose variables,
    kept in the run directory so a resumed project reads the same ones. Answers (stack, context, directory)."""
    overrides = dict(option.split("=", 1) for option in sources)
    variables = {**source_paths(overrides), **(settings or {})}
    project = prefix + secrets.token_hex(5)
    directory = LOCAL / project
    directory.mkdir(mode=0o700, parents=True)
    ctx = Context(directory / "context.json", credentials.generate(directory))
    variables.update(HARNESS_DIR=HERE.as_posix(), RUN_DIR=directory.as_posix())
    credentials.env_file(directory / "compose.env", variables)
    (directory / "stack.json").write_text(json.dumps({"project": project, "files": list(files),
                                                      "profiles": list(profiles)}), encoding="utf-8")
    return Stack(project, _compose_env(variables), files, profiles), ctx, directory


def _settings(directory):
    variables = {}
    for line in (directory / "compose.env").read_text().splitlines():
        key, _, value = line.partition("=")
        variables[key] = value.strip("'")
    return variables


def remember(directory, settings):
    """Change settings a preserved run directory keeps, for the next `attach`."""
    credentials.env_file(directory / "compose.env", {**_settings(directory), **settings})


def attach(directory):
    """The stack and context of a preserved run directory."""
    record = json.loads((directory / "stack.json").read_text())
    variables = _settings(directory)
    ctx = Context(directory / "context.json", json.loads((directory / "context.json").read_text()))
    return Stack(record["project"], _compose_env(variables), record["files"], record["profiles"]), ctx


def start_core(stack, ctx, directory, images=()):
    """Build the images, create the Kafka TLS certificate, start the core services and bootstrap M4's
    private admin (its token is shown once and kept only in the run directory)."""
    stack.compose("config", "--quiet")
    stack.compose("build", *CORE_IMAGES, *images)
    run_process(["docker", "run", "--rm", "--network", "none", "-v", str(directory) + ":/out",
                 "pymthouse-e2e/fixture:local", "openssl", "req", "-x509", "-newkey", "rsa:2048",
                 "-nodes", "-days", "2", "-subj", "/CN=batteries", "-addext",
                 "subjectAltName=DNS:batteries", "-keyout", "/out/tls.key", "-out", "/out/ca.crt"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    stack.compose("up", "-d", "--wait", "--wait-timeout", "150", *CORE_SERVICES)
    stack.compose("run", "--rm", "--no-deps", "-T", "topics")
    ctx.merge({"admin": json.loads(stack.compose("exec", "-T", "m4", "lpb", "bootstrap-admin",
                                                 capture=True))["token"]})


def teardown(stack, directory):
    stack.compose("down", "--volumes", "--remove-orphans")
    # The directory was allocated with a fresh random name by the invocation that created it.
    shutil.rmtree(directory)
