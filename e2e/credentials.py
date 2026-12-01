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


def service_env(directory, c):
    """Env files for the services that start after M4 issued its admin token and the chain is known."""
    env_file(directory / "signer.env", dict(LOCAL_CONTROLLER=c["controller"], WEBHOOK_TOKEN=c["webhook_token"],
                                           LP_KAFKAUSER="producer", LP_KAFKAPASSWORD=c["kafka_password"]))
    env_file(directory / "builder.env", dict(
        DATABASE_URL=f"postgresql://e2e:{c['db_password']}@postgres:5432/e2e",
        NEXTAUTH_SECRET=c["nextauth"], AUTH_TOKEN_PEPPER=c["pepper"], CRON_SECRET=c["cron_secret"],
        STRIPE_SANDBOX_CONNECT_WEBHOOK_SECRET=c["stripe_secret"],
        STRIPE_SANDBOX_WEBHOOK_SECRET=c["stripe_platform_secret"], M4_ADMIN_TOKEN=c["admin"]))
    env_file(directory / "worker.env", dict(SETTLEMENT_STRIPE_SECRET_KEY=c["stripe_key"],
                                           SETTLEMENT_STRIPE_SANDBOX_SECRET_KEY=c["stripe_key"],
                                           M4_ADMIN_TOKEN=c["admin"]))
