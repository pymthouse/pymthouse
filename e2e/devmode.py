"""Dev mode: the whole split stack left running for a human, with PymtHouse on real Stripe TEST mode.

Money paths and who drives them:
- Prepaid purchases are real Stripe test-mode Checkout on the demo app's TEST connected account; Stripe's
  events reach PymtHouse through a host `stripe listen` this process runs.
- Usage is simulated: fixture ticket events at Batteries' accounting boundary (`dev.py usage`).
- Usage invoices stay on settlement's stripefake and the OpenMeter fixture (`dev.py invoice`).
"""
import json
import signal
import socket
import time
from pathlib import Path

import credentials
import project
import provider_env
import stages
from stripe_plane import StripeTestMode

FILES = ("compose.yaml", "compose.dev.yaml")
DEMO_USER = "usr_demo_adam"  # the livepeer app's mock sign-in user; its actor id is its user id
ACCOUNT_LABEL = "demo-app"
CURRENT = project.LOCAL / "dev-current"
WEBHOOK = "http://localhost:3001/webhooks/stripe/sandbox"
DEV_SERVICES = ("signer", "builder", "worker", "engine")
# The host ports compose.dev.yaml publishes on 127.0.0.1, with what answers there. Keep the two in step.
PORTS = {3001: ("PymtHouse (UI, API)", "http://localhost:3001"),
         18280: ("Tenant work engine", "http://127.0.0.1:18280"),
         18080: ("M4 public tenant API", "http://127.0.0.1:18080"),
         18081: ("M4 private admin API", "http://127.0.0.1:18081"),
         18181: ("Batteries management", "http://127.0.0.1:18181"),
         18090: ("Settlement producer", "http://127.0.0.1:18090"),
         18888: ("OpenMeter fixture", "http://127.0.0.1:18888")}
# The livepeer app's host port is a setting (`--livepeer-port`), since 3000 is often another local app's.
# It is kept in the run directory as the Compose variable LIVEPEER_PORT; the app itself listens on 3000.
LIVEPEER_PORT = 3010


def current_directory(name=None):
    """The run directory of a named dev project, else of the latest one started."""
    if not name:
        if not CURRENT.exists():
            raise RuntimeError("No dev project is recorded; start one with `python e2e/run.py --dev --keep`")
        name = CURRENT.read_text().strip()
    directory = project.LOCAL / name
    if not (directory / "stack.json").exists():
        raise RuntimeError(f"No preserved dev project {name}")
    return directory


# --- seeding -------------------------------------------------------------------------------------------

def livepeer_instance_config(source):
    """The app's `full` preset with PymtHouse as its payment provider, selling a $20 pack (the click-through's
    purchase) beside $10 and $50 ones."""
    config = json.loads((source / "packages/config/presets/full.json").read_text())
    config.pop("$schema", None)
    config["payments"] = {"provider": "pymthouse", "pymthouse": {
        "packs": [{"priceUsd": 10}, {"priceUsd": 20, "popular": True}, {"priceUsd": 50}]}}
    return json.dumps(config, indent=2)


def seed(stack, ctx, directory, stripe, livepeer_source):
    ctx.merge(stack.fixture("dev-seed"))
    say(f"Stripe test platform {stripe.platform['name']} ({stripe.platform['id']}); finding or creating the "
        "demo app's TEST connected account...")
    ctx.merge({"account": stripe.demo_account(ACCOUNT_LABEL), **listener_secrets(stripe)})
    write_service_env(stack, ctx, directory, stripe)
    stack.compose("run", "--rm", "--no-deps", "-T", "signer-wallet")
    stack.compose("up", "-d", *DEV_SERVICES)
    stack.wait_for_table("clearinghouse_prepaid_receipts")
    stages.insert_app(stack, ctx)
    # Readiness flags come from Stripe's own read of the account, through PymtHouse's sync.
    say("Connect status: " + stack.builder_script("e2e-dev-connect-sync.ts", ctx["app"], capture=True).strip())
    # No user is allotted here: the tenant app allots each user through the work engine at sign-in and
    # registers its route, which is what the click-through exercises (`dev.py allot` without the app).
    stages.cut_over(stack, ctx, lambda: None)
    ctx.merge({"engine_admin": json.loads(stack.compose("exec", "-T", "engine", "lpb", "bootstrap-admin",
                                                    capture=True))["token"]})
    ctx.merge(stack.fixture("dev-engine-keys", actor=DEMO_USER))
    if livepeer_source:
        credentials.livepeer_env(directory, ctx, livepeer_instance_config(livepeer_source))
        stack.compose("up", "-d", "livepeer")
    ctx.merge({"dev_seeded": True})


def listener_secrets(stripe):
    """PymtHouse tells a Connect delivery from a platform one by which endpoint secret verifies it, but
    `stripe listen` signs both of its forwards with one secret. That secret is therefore PymtHouse's
    Connect secret, so end-user Checkout payments (Connect events) verify as Connect-signed. The platform
    secret is a generated one nothing signs with: platform-only flows (owner top-ups) are refused here."""
    return {"stripe_secret": stripe.webhook_secret(), "stripe_platform_secret": "whsec_" + credentials.fresh()}


def write_service_env(stack, ctx, directory, stripe):
    """PymtHouse gets the Stripe test key and, with `--pymthouse-env`, that file's Turnkey and OpenMeter
    settings (re-read on every start, so a rotated key there is picked up by `--resume`)."""
    providers = provider_env.provider_settings(stack.env.get("PYMTHOUSE_ENV"))
    credentials.service_env(directory, ctx, builder_extra={"STRIPE_SANDBOX_SECRET_KEY": stripe.secret_key,
                                                           **providers})
    credentials.engine_env(directory, ctx)


# --- the running stack ---------------------------------------------------------------------------------

def say(message):
    print(message, flush=True)


def livepeer_port(stack, livepeer):
    """The livepeer app's host port in a project, or None when the project runs without the app."""
    return int(stack.env.get("LIVEPEER_PORT") or LIVEPEER_PORT) if livepeer else None


def host_ports(app_port):
    """Dev mode's host ports on 127.0.0.1 with what answers there, with the livepeer app's when it runs."""
    if app_port in PORTS:
        raise ValueError(f"--livepeer-port {app_port} is already {PORTS[app_port][0]}'s port")
    ports = dict(PORTS)
    if app_port:
        ports[app_port] = ("livepeer app", f"http://localhost:{app_port}")
    return ports


def require_free_ports(ports):
    """Fail before building anything when another process holds one of dev mode's host ports."""
    taken = []
    for port in ports:
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                taken.append(port)
    if taken:
        raise RuntimeError(f"Host ports in use on 127.0.0.1: {taken}. Stop what holds them (another dev "
                           "project: `python e2e/dev.py down`), or move the livepeer app with "
                           "`--livepeer-port`, and start again")


def summary(stack, ctx, directory, livepeer, keep):
    say(f"\nDev stack {stack.project} is up.")
    for name, url in host_ports(livepeer_port(stack, livepeer)).values():
        say(f"  {name:<22} {url}")
    context = directory / "context.json"
    say(f"\n  Demo app client id     {ctx['client']} (M2M {ctx['m2m_client']}, app {ctx['app']})")
    say(f"  Demo tenant            {ctx['tenant']}")
    say(f"  Demo user / actor      {DEMO_USER}")
    say(f"  Connected account      {ctx['account']} (Stripe test mode)")
    connected = provider_env.describe(provider_env.provider_settings(stack.env.get("PYMTHOUSE_ENV")))
    say("  PymtHouse providers    " + (", ".join(connected) if connected else
                                     "none (sign in at /login/admin; OpenMeter calls are skipped)"))
    say(f"  Credentials            jq -r '.m2m_secret, .admin, .engine_admin, .cron_secret' {context}")
    say(f"  stripe listen log      {directory / 'stripe-listen.log'}")
    say("\n  python e2e/dev.py status | checkout --usd 20 | usage --actor usr_demo_adam --usd 2 | "
        "invoice --usd 7 | reconcile | release RECEIPT | allot --actor ID")
    say("Ctrl-C stops the stack" + (" and keeps it (--keep)." if keep else " and removes it."))


def serve(stack, ctx, directory, stripe, livepeer, keep):
    listener = stripe.listen(WEBHOOK, directory / "stripe-listen.log")
    try:
        listener.wait_ready()
        summary(stack, ctx, directory, livepeer, keep)
        stop = []
        signal.signal(signal.SIGTERM, lambda *_: stop.append(True))
        while not stop:
            if not listener.alive():
                say(f"`stripe listen` exited (see {listener.log_path}); restarting it.")
                listener.stop()
                listener = stripe.listen(WEBHOOK, directory / "stripe-listen.log")
            time.sleep(2)
    except KeyboardInterrupt:
        pass
    finally:
        listener.stop()


def provider_source(args):
    """The `--pymthouse-env` setting a project keeps, checked up front (a missing file fails before building)."""
    if not args.pymthouse_env:
        return {}
    provider_env.provider_settings(args.pymthouse_env)
    return {"PYMTHOUSE_ENV": str(Path(args.pymthouse_env).expanduser().resolve())}


def run(args):
    # Refuse before building anything unless Stripe accepts a test-mode key.
    stripe = StripeTestMode.from_environment()
    if args.resume is not None:
        return resume(args, stripe)
    livepeer = any(option.split("=", 1)[0] == "livepeer" for option in args.source)
    require_free_ports(host_ports(args.livepeer_port if livepeer else None))
    settings = {"LIVEPEER_PORT": str(args.livepeer_port), **provider_source(args)}
    stack, ctx, directory = project.create(args.source, "pmth-dev-", FILES, ("livepeer",) if livepeer else (),
                                           settings)
    CURRENT.write_text(stack.project, encoding="utf-8")
    ctx.merge({**credentials.dev_generate(directory), "end_user": DEMO_USER, "actor": DEMO_USER})
    say("Dev project " + stack.project)
    try:
        project.start_core(stack, ctx, directory, images=["livepeer"] if livepeer else [])
        livepeer_source = Path(stack.env["LIVEPEER_SRC"]) if livepeer else None
        seed(stack, ctx, directory, stripe, livepeer_source)
        serve(stack, ctx, directory, stripe, livepeer, args.keep)
    finally:
        finish(stack, directory, args.keep)


def resume(args, stripe):
    """Restart a preserved dev project: the same containers and volumes, so nothing is seeded again. The
    webhook secret is read again in case the Stripe CLI login changed."""
    directory = current_directory(args.resume)
    if args.pymthouse_env:  # a resumed project can be linked to the providers, or pointed at another file
        project.remember(directory, provider_source(args))
    stack, ctx = project.attach(directory)
    if not ctx.get("dev_seeded"):
        raise RuntimeError(f"{stack.project} was not fully seeded; remove it with `python e2e/dev.py down`")
    CURRENT.write_text(stack.project, encoding="utf-8")
    # Only the CLI's secret can change (a new `stripe login`); the platform secret stays the one generated.
    ctx.merge({"stripe_secret": stripe.webhook_secret()})
    write_service_env(stack, ctx, directory, stripe)
    livepeer = "livepeer" in stack.profiles
    if not stack.running():  # a kept project still running holds its own ports
        require_free_ports(host_ports(livepeer_port(stack, livepeer)))
    say("Resuming dev project " + stack.project)
    try:
        # Compose recreates a service whose env file changed (a new webhook secret) and starts the rest.
        stack.compose("up", "-d", "--wait", "--wait-timeout", "150", *project.CORE_SERVICES)
        stack.compose("up", "-d", *DEV_SERVICES, *(["livepeer"] if livepeer else []))
        serve(stack, ctx, directory, stripe, livepeer, args.keep)
    finally:
        finish(stack, directory, args.keep)


def finish(stack, directory, keep):
    if keep:
        say(f"Kept {stack.project}; resume with `python e2e/run.py --dev --keep --resume`, remove with "
            "`python e2e/dev.py down`.")
        return
    project.teardown(stack, directory)
    if CURRENT.exists() and CURRENT.read_text().strip() == stack.project:
        CURRENT.unlink()

