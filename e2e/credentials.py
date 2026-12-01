"""Per-run credentials and the env files each service reads. Everything is generated fresh into the run
directory and discarded with it."""
import base64
import hashlib
import secrets

# PBKDF2 parameters of the Builder's token hash (src/lib/token-hash.ts), keyed by AUTH_TOKEN_PEPPER.
TOKEN_HASH_ITERATIONS = 600_000


def env_file(path, values):
    # Compose's single-quoted format keeps JSON and generated secrets literal.
    path.write_text("".join(f"{key}='{value}'\n" for key, value in values.items()), encoding="utf-8")


def fresh():
    return secrets.token_hex(32)


def generate(directory):
    """Create the run's secrets and the env files every service needs at startup."""
    c = {key: fresh() for key in ("db_password", "nextauth", "pepper", "batteries_token", "grants_token",
                                  "webhook_token", "kafka_password", "accounting", "cron_secret", "m2m_secret")}
    c.update(stripe_key="sk_test_" + fresh(), stripe_secret="whsec_" + fresh(),
             stripe_platform_secret="whsec_" + fresh(), settlement_secret="whsec_" + fresh(),
             om_secret="whsec_" + base64.b64encode(secrets.token_bytes(32)).decode(),
             om_customer="om-customer-e2e", actor="e2e-actor", client="app_e2e", m2m_client="m2m_e2e",
             end_user="e2e-user", account="acct_e2e", app="e2e-app", owner="e2e-owner")
    # The M2M client's stored secret hash, as the Builder computes it when it issues one.
    c["m2m_hash"] = hashlib.pbkdf2_hmac("sha256", c["m2m_secret"].encode(), c["pepper"].encode(),
                                        TOKEN_HASH_ITERATIONS, 32).hex()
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
    env_file(directory / "db.env", dict(POSTGRES_USER="e2e", POSTGRES_DB="e2e", POSTGRES_PASSWORD=c["db_password"]))
    env_file(directory / "m4.env", dict(LPB_BATTERIES_TOKEN=c["batteries_token"],
                                       LPB_BATTERIES_GRANTS_TOKEN=c["grants_token"]))
    env_file(directory / "producer.env",
             dict(SETTLEMENT_STRIPE_WEBHOOK_SECRETS="whsec_" + fresh(),
                  SETTLEMENT_STRIPE_SANDBOX_WEBHOOK_SECRETS=c["settlement_secret"],
                  SETTLEMENT_OPENMETER_WEBHOOK_SECRETS=c["om_secret"]))
    for name in ("signer", "builder", "worker"):
        env_file(directory / (name + ".env"), {})
    return c


def service_env(directory, c, builder_extra=None):
    """Env files for the services that start after M4 issued its admin token and the chain is known.
    `builder_extra` adds settings only dev mode gives the Builder (its Stripe test key)."""
    env_file(directory / "signer.env", dict(LOCAL_CONTROLLER=c["controller"], WEBHOOK_TOKEN=c["webhook_token"],
                                           LP_KAFKAUSER="producer", LP_KAFKAPASSWORD=c["kafka_password"]))
    env_file(directory / "builder.env", dict(
        DATABASE_URL=f"postgresql://e2e:{c['db_password']}@postgres:5432/e2e",
        NEXTAUTH_SECRET=c["nextauth"], AUTH_TOKEN_PEPPER=c["pepper"], CRON_SECRET=c["cron_secret"],
        STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET=c["stripe_secret"],
        STRIPE_SANDBOX_WEBHOOK_SECRET=c["stripe_platform_secret"], M4_ADMIN_TOKEN=c["admin"],
        **(builder_extra or {})))
    env_file(directory / "worker.env", dict(SETTLEMENT_STRIPE_SECRET_KEY=c["stripe_key"],
                                           SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY=c["stripe_key"],
                                           M4_ADMIN_TOKEN=c["admin"]))


# --- dev mode ----------------------------------------------------------------------------------------------

def dev_generate(directory):
    """Secrets only the dev services use, generated once per dev project, and their env files, empty until
    onboarding and the seed fill them."""
    for name in ("engine", "livepeer", "livepeer-db"):
        env_file(directory / (name + ".env"), {})
    return {"engine_secret_key": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
            "livepeer_db_password": fresh(), "livepeer_session": fresh()}


def engine_env(directory, c):
    """The tenant work engine: the tenant admin key M4 issued at onboarding and its own SecretStore key."""
    env_file(directory / "engine.env", dict(LPB_CLEARINGHOUSE_TOKEN=c["tenant_token"],
                                           LPB_CLEARINGHOUSE_TENANT_ID=c["tenant"],
                                           LPB_SECRET_KEY=c["engine_secret_key"]))


def livepeer_env(directory, c, instance_config):
    """The tenant app's settings (names from its .env.example) and its instance config."""
    env_file(directory / "livepeer-db.env", dict(POSTGRES_USER="livepeer", POSTGRES_DB="livepeer",
                                                POSTGRES_PASSWORD=c["livepeer_db_password"]))
    env_file(directory / "livepeer.env", dict(
        DATABASE_URL=f"postgres://livepeer:{c['livepeer_db_password']}@livepeer-db:5432/livepeer",
        ENGINE_URL="http://engine:8080", CLEARINGHOUSE_URL="", ENGINE_ADMIN_TOKEN=c["engine_tenant_admin"],
        ENGINE_READER_TOKEN=c["engine_reader"], BUILDER_API_KEY=c["engine_actor_key"],
        SESSION_SECRET=c["livepeer_session"], MOCK_ONLY="",
        PYMTHOUSE_URL="http://m4:3001", PYMTHOUSE_CLIENT_ID=c["client"],
        PYMTHOUSE_M2M_CLIENT_ID=c["m2m_client"], PYMTHOUSE_CLIENT_SECRET=c["m2m_secret"],
        PYMTHOUSE_LIVEMODE="false"))
    (directory / "livepeer-instance.json").write_text(instance_config, encoding="utf-8")
    # The app runs as an unprivileged user; it reads its config through a read-only bind mount.
    (directory / "livepeer-instance.json").chmod(0o644)
