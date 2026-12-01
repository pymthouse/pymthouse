"""Real Stripe TEST mode for dev mode: the platform key, the demo app's connected account, and a
`stripe listen` forwarder into PymtHouse's sandbox webhook route.

Only test-mode keys are ever accepted. The key is never printed; it is handed to PymtHouse through the
run directory's builder.env and to the Stripe CLI through its environment, never its arguments.
"""
import json
import os
import re
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

API = "https://api.stripe.com"
TEST_PREFIXES = ("sk_test_", "rk_test_")
# The metadata tag that finds this machine's demo account again instead of creating one per run.
ACCOUNT_TAG = "pymthouse_e2e_dev"


class StripeUnavailable(RuntimeError):
    pass


def _cli_test_key():
    """The Stripe CLI's test key for its default profile (`stripe config --list`)."""
    try:
        listing = subprocess.run(["stripe", "config", "--list"], capture_output=True, text=True,
                                 check=True).stdout
    except (OSError, subprocess.CalledProcessError) as exc:
        raise StripeUnavailable("Set STRIPE_TEST_SECRET_KEY or log in with the Stripe CLI (`stripe login`)") from exc
    section = re.search(r"^\[default\]\s*$(.*?)(?=^\[|\Z)", listing, re.M | re.S)
    found = re.search(r"^test_mode_api_key\s*=\s*'([^']+)'", section[1] if section else "", re.M)
    if not found:
        raise StripeUnavailable("The Stripe CLI has no test-mode key; run `stripe login`")
    return found[1]


def _all_events_option():
    """Newer Stripe CLIs forward nothing unless asked; `--all-snapshot` is their spelling of the older
    CLIs' default (every snapshot event), which those older CLIs reject."""
    usage = subprocess.run(["stripe", "listen", "--help"], capture_output=True, text=True).stdout
    return ["--all-snapshot"] if "--all-snapshot" in usage else []


class StripeTestMode:
    def __init__(self, key):
        if not key.startswith(TEST_PREFIXES):
            raise StripeUnavailable("Refusing to start: the Stripe key is not a test-mode key "
                                    "(sk_test_ or rk_test_)")
        self._key = key
        self.platform = None

    @classmethod
    def from_environment(cls):
        """STRIPE_TEST_SECRET_KEY, else the Stripe CLI's test key; refused unless it is a test-mode key
        Stripe still accepts."""
        plane = cls(os.environ.get("STRIPE_TEST_SECRET_KEY", "").strip() or _cli_test_key())
        try:
            account = plane._call("GET", "/v1/account")
        except StripeUnavailable as exc:
            raise StripeUnavailable(f"Stripe refused the test key ({exc}). Run `stripe login` or set "
                                    "STRIPE_TEST_SECRET_KEY") from None
        plane.platform = {"id": account["id"],
                          "name": (account.get("settings") or {}).get("dashboard", {}).get("display_name")}
        return plane

    @property
    def secret_key(self):
        return self._key

    def _call(self, method, path, fields=None, account=None):
        headers = {"Authorization": "Bearer " + self._key}
        if account:
            headers["Stripe-Account"] = account
        data = urlencode(fields or {}).encode() if method == "POST" else None
        if data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        try:
            with urlopen(Request(API + path, data=data, method=method, headers=headers), timeout=30) as resp:
                return json.loads(resp.read())
        except HTTPError as exc:
            try:
                message = json.loads(exc.read()).get("error", {}).get("message", "")
            except ValueError:
                message = ""
            # Stripe's messages echo a masked key; keep no part of it.
            message = re.sub(r"\b[sr]k_(test|live)_[*A-Za-z0-9]+", "<key>", message)
            raise StripeUnavailable(f"{method} {path}: HTTP {exc.code} {message}") from None
        except URLError as exc:
            raise StripeUnavailable(f"{method} {path}: {exc.reason}") from None

    # --- the demo app's connected account -------------------------------------------------------------

    def demo_account(self, app_label, timeout=90):
        """A charges-enabled TEST connected account for the demo app, found again by its metadata tag or
        created fully onboarded with Stripe's documented test-mode values. Answers its acct_ id."""
        account = self._find_account(app_label) or self._create_account(app_label)
        deadline = time.monotonic() + timeout
        while not (account.get("charges_enabled") and account.get("details_submitted")):
            if time.monotonic() >= deadline:
                due = (account.get("requirements") or {}).get("currently_due")
                raise StripeUnavailable(f"Connected account {account['id']} is not charges-enabled; due: {due}")
            time.sleep(3)
            account = self._call("GET", "/v1/accounts/" + account["id"])
        return account["id"]

    def _find_account(self, app_label):
        after = None
        while True:
            page = self._call("GET", "/v1/accounts?" + urlencode(
                {"limit": 100, **({"starting_after": after} if after else {})}))
            for account in page["data"]:
                if (account.get("metadata") or {}).get(ACCOUNT_TAG) == app_label:
                    return account
            if not page.get("has_more"):
                return None
            after = page["data"][-1]["id"]

    def _create_account(self, app_label):
        """A platform-controlled (Custom) account: the only kind whose onboarding can be completed through
        the API. The values are Stripe's test-mode verification shortcuts (docs.stripe.com/connect/testing)."""
        return self._call("POST", "/v1/accounts", {
            "country": "US", "email": "dev-merchant@example.com", "business_type": "individual",
            "controller[requirement_collection]": "application",
            "controller[stripe_dashboard][type]": "none",
            "controller[fees][payer]": "application",
            "controller[losses][payments]": "application",
            "capabilities[card_payments][requested]": "true",
            "capabilities[transfers][requested]": "true",
            "business_profile[name]": "PymtHouse dev demo merchant",
            "business_profile[url]": "https://accessible.stripe.com",
            "business_profile[mcc]": "5734",
            "individual[first_name]": "Dev", "individual[last_name]": "Merchant",
            "individual[email]": "dev-merchant@example.com", "individual[phone]": "0000000000",
            "individual[dob][day]": "1", "individual[dob][month]": "1", "individual[dob][year]": "1901",
            "individual[id_number]": "000000000",
            "individual[address][line1]": "address_full_match", "individual[address][city]": "Schenectady",
            "individual[address][state]": "NY", "individual[address][postal_code]": "12345",
            "external_account": "btok_us_verified",
            "tos_acceptance[date]": str(int(time.time())), "tos_acceptance[ip]": "127.0.0.1",
            "metadata[" + ACCOUNT_TAG + "]": app_label,
        })

    # --- webhooks -------------------------------------------------------------------------------------

    def _cli_env(self):
        # The CLI reads STRIPE_API_KEY; the key never appears in a process listing.
        return {**os.environ, "STRIPE_API_KEY": self._key}

    def webhook_secret(self):
        """The whsec_ `stripe listen` signs with on this machine, read without listening, so PymtHouse is
        configured with it before it starts."""
        out = subprocess.run(["stripe", "listen", "--print-secret"], env=self._cli_env(), capture_output=True,
                             text=True, timeout=60)
        found = re.search(r"whsec_[A-Za-z0-9]+", out.stdout)
        if out.returncode or not found:
            raise StripeUnavailable("`stripe listen --print-secret` failed; run `stripe login`")
        return found[0]

    def listen(self, forward_to, log_path):
        """Forward platform and Connect events to `forward_to`. Answers the running process; its output
        (which carries no key) goes to `log_path`."""
        log = open(log_path, "ab")  # noqa: SIM115 - owned by the returned Listener
        process = subprocess.Popen(["stripe", "listen", *_all_events_option(), "--forward-to", forward_to,
                                    "--forward-connect-to", forward_to], env=self._cli_env(),
                                   stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        return Listener(process, log, log_path)


class Listener:
    def __init__(self, process, log, log_path):
        self.process, self.log, self.log_path = process, log, log_path

    def wait_ready(self, timeout=60):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise StripeUnavailable(f"`stripe listen` exited; see {self.log_path}")
            if "Ready!" in self.log_path.read_text(errors="replace"):
                return
            time.sleep(0.5)
        raise StripeUnavailable(f"`stripe listen` did not become ready; see {self.log_path}")

    def alive(self):
        return self.process.poll() is None

    def stop(self):
        if self.alive():
            self.process.terminate()
            try:
                self.process.wait(10)
            except subprocess.TimeoutExpired:
                self.process.kill()
        self.log.close()
