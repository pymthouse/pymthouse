"""Build and exercise a fresh, isolated Compose project. Requires Docker Compose v2, Git and Python 3."""
import argparse
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
LOCAL = HERE / ".local"


def run_process(args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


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


def env_file(path, values):
    # Compose's single-quoted format keeps JSON and generated secrets literal.
    path.write_text("".join(f"{key}='{value}'\n" for key, value in values.items()), encoding="utf-8")


def credentials(directory):
    fresh = lambda: secrets.token_hex(32)
    c = {key: fresh() for key in ("db_password", "nextauth", "pepper", "batteries_token",
                                  "grants_token", "webhook_token", "kafka_password", "accounting")}
    c.update(stripe_key="sk_test_" + fresh(), stripe_secret="whsec_" + fresh(),
             settlement_secret="whsec_" + fresh(),
             om_secret="whsec_" + base64.b64encode(secrets.token_bytes(32)).decode(),
             om_customer="om-customer-e2e", actor="e2e-actor", client="app_e2e",
             end_user="e2e-user", account="acct_e2e", app="e2e-app")
    (directory / "signer-password").write_text(fresh(), encoding="ascii")
    (directory / "batteries-creds.toml").write_text(f'''
[[credentials]]
id = "engine"
secret = "{c['batteries_token']}"
[credentials.management]
allow = ["grants.fund", "allocations.create", "allocations.fund", "allocations.read", "allocations.status", "allocations.revoke", "api_keys.create", "api_keys.read", "api_keys.revoke", "usage.read"]
[[credentials]]
id = "grants"
secret = "{c['grants_token']}"
[credentials.management]
allow = ["grants.read", "grants.create", "grants.fund", "grants.status", "allocations.read", "escrow.read"]
[[credentials]]
id = "signer"
secret = "{c['webhook_token']}"
[credentials.webhook]
authorize = true
[[credentials]]
id = "accounting"
secret = "{c['accounting']}"
[credentials.kafka]
username = "accounting"
allow = ["read"]
accounting = true
[[credentials]]
id = "producer"
secret = "{c['kafka_password']}"
[credentials.kafka]
username = "producer"
allow = ["write"]
''', encoding="utf-8")
    env_file(directory / "db.env", dict(POSTGRES_USER="e2e", POSTGRES_DB="e2e",
                                       POSTGRES_PASSWORD=c["db_password"]))
    env_file(directory / "m4.env", dict(LPB_BATTERIES_TOKEN=c["batteries_token"],
                                       LPB_BATTERIES_GRANTS_TOKEN=c["grants_token"]))
    env_file(directory / "producer.env",
             dict(SETTLEMENT_STRIPE_WEBHOOK_SECRETS="whsec_" + fresh(),
                  SETTLEMENT_STRIPE_SANDBOX_WEBHOOK_SECRETS=c["settlement_secret"],
                  SETTLEMENT_OPENMETER_WEBHOOK_SECRETS=c["om_secret"]))
    for name in ("signer", "builder", "worker"):
        env_file(directory / (name + ".env"), {})
    return c


def launch(args):
    overrides = dict(option.split("=", 1) for option in args.source)
    variables = source_paths(overrides)
    project = "pmth-e2e-" + secrets.token_hex(5)
    directory = LOCAL / project
    directory.mkdir(mode=0o700, parents=True)
    c = credentials(directory)
    env = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    env.update(variables, HARNESS_DIR=HERE.as_posix(), RUN_DIR=directory.as_posix(),
               COMPOSE_DISABLE_ENV_FILE="1")
    env_file(directory / "compose.env", {**variables, "HARNESS_DIR": HERE.as_posix(),
                                          "RUN_DIR": directory.as_posix()})
    # Never inherit app/service credentials. Compose interpolates only the explicit paths and tags.
    command = ["docker", "compose", "-f", str(HERE / "compose.yaml"), "-p", project]
    def compose(*parts, capture=False, stdin=None):
        return run_process([*command, *parts], cwd=HERE, env=env, input=stdin,
                           stdout=subprocess.PIPE if capture else None).stdout
    def fixture(action):
        return compose("run", "--rm", "--no-deps", "-T", "fixture",
                       "python", "/fixture/flow.py", action, capture=True)
    def save_context():
        (directory / "context.json").write_text(json.dumps(c), encoding="utf-8")

    print("Local project " + project, flush=True)
    try:
        compose("config", "--quiet")
        compose("build", "fixture", "builder", "worker", "m4", "batteries", "delivery-worker")
        run_process(["docker", "run", "--rm", "--network", "none", "-v", str(directory) + ":/out",
                     "pymthouse-e2e/fixture:local", "openssl", "req", "-x509", "-newkey", "rsa:2048",
                     "-nodes", "-days", "2", "-subj", "/CN=batteries", "-addext",
                     "subjectAltName=DNS:batteries", "-keyout", "/out/tls.key", "-out", "/out/ca.crt"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        compose("up", "-d", "--wait", "--wait-timeout", "150", "batteries", "kafka-tls", "geth",
                "m4", "postgres", "redis", "redpanda", "openmeter", "producer", "stripefake")
        compose("run", "--rm", "--no-deps", "-T", "topics")
        c["admin"] = json.loads(compose("exec", "-T", "m4", "lpb", "bootstrap-admin", capture=True))["token"]
        save_context()
        # Capture the new secrets locally. Each M4 bootstrap/allot command reveals its credential once.
        c.update(json.loads(fixture("seed")))
        save_context()
        env_file(directory / "signer.env", dict(LOCAL_CONTROLLER=c["controller"],
                 WEBHOOK_TOKEN=c["webhook_token"], LP_KAFKAUSER="producer", LP_KAFKAPASSWORD=c["kafka_password"]))
        env_file(directory / "builder.env", dict(
            DATABASE_URL=f"postgresql://e2e:{c['db_password']}@postgres:5432/e2e",
            NEXTAUTH_SECRET=c["nextauth"], AUTH_TOKEN_PEPPER=c["pepper"],
            STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET=c["stripe_secret"], M4_ADMIN_TOKEN=c["admin"],
            M4_TENANT_TOKENS=json.dumps({c["tenant"]: c["tenant_token"]})))
        env_file(directory / "worker.env", dict(SETTLEMENT_STRIPE_SECRET_KEY=c["stripe_key"],
            SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY=c["stripe_key"], M4_ADMIN_TOKEN=c["admin"],
            SETTLEMENT_M4_CUSTOMER_GRANTS=json.dumps({"sandbox:" + c["om_customer"]: c["tenant"]})))
        compose("run", "--rm", "--no-deps", "-T", "signer-wallet")
        compose("up", "-d", "signer", "builder", "worker")
        print("Seeded the M4 tenant, actor allocation and API key.", flush=True)
        # Wait for the real Builder migrations before inserting the sandbox application and its route.
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            result = compose("exec", "-T", "postgres", "psql", "-U", "e2e", "-d", "e2e", "-Atc",
                             "SELECT to_regclass('public.clearinghouse_payment_routes')", capture=True)
            if result.strip() == "clearinghouse_payment_routes":
                break
            time.sleep(1)
        else:
            raise RuntimeError("Builder migration 0055 did not create the payment routes table")
        sql = (HERE / "seed.sql").read_text()
        compose("exec", "-T", "postgres", "psql", "-U", "e2e", "-d", "e2e", "-v", "ON_ERROR_STOP=1",
                "-v", "tenant=" + c["tenant"], "-v", "allocation=" + c["allocation"], stdin=sql)
        for action in ("prepaid", "usage", "invoice"):
            print(fixture(action).strip(), flush=True)
        print(compose("run", "--rm", "--no-deps", "-T", "delivery-worker", capture=True).strip(),
              flush=True)
        print("Payment, replay, usage and delivery-credit assertions passed.", flush=True)
    finally:
        if args.keep:
            print("Preserved run files in " + str(directory), flush=True)
        else:
            compose("down", "--volumes", "--remove-orphans")
            # This directory was allocated with a fresh random name by this invocation.
            import shutil
            shutil.rmtree(directory)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keep", action="store_true", help="keep this project's containers and generated fixtures")
    parser.add_argument("--source", action="append", default=[], metavar="COMPONENT=DIR",
                        help="build a local worktree in place of one lockfile pin")
    try:
        launch(parser.parse_args())
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
