"""Host-side handle on one Compose project: services, in-network fixture actions, SQL and Builder scripts."""
import json
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent


def run_process(args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


class Context(dict):
    """The run's shared state: generated credentials plus what each step learned. The fixture reads it
    from the run directory; every merge is written back before the next step."""

    def __init__(self, path, values):
        super().__init__(values)
        self.path = path
        self.save()

    def save(self):
        self.path.write_text(json.dumps(self), encoding="utf-8")

    def merge(self, values):
        self.update(values)
        self.save()


class Stack:
    def __init__(self, project, env, files=("compose.yaml",), profiles=()):
        """`files` are Compose files in the harness directory, layered in order; `profiles` are enabled on
        every command, so the services they hold behave like the others."""
        self.project = project
        self.env = env
        self.files = tuple(files)
        self.profiles = tuple(profiles)
        self.command = ["docker", "compose"]
        for name in self.files:
            self.command += ["-f", str(HERE / name)]
        for profile in self.profiles:
            self.command += ["--profile", profile]
        self.command += ["-p", project]

    def compose(self, *parts, capture=False, stdin=None):
        return run_process([*self.command, *parts], cwd=HERE, env=self.env, input=stdin,
                           stdout=subprocess.PIPE if capture else None).stdout

    def fixture(self, action, **params):
        """Run one in-network fixture action; answers its JSON result. Keyword parameters reach the action
        as its keyword arguments."""
        extra = [json.dumps(params)] if params else []
        out = self.compose("run", "--rm", "--no-deps", "-T", "fixture", "python", "/fixture/flow.py", action,
                           *extra, capture=True)
        return json.loads(out.strip().splitlines()[-1]) if out.strip() else {}

    def sql(self, statement=None, script=None, **variables):
        """Run SQL in the project's PostgreSQL; answers psql's unaligned output."""
        args = ["exec", "-T", "postgres", "psql", "-U", "e2e", "-d", "e2e", "-v", "ON_ERROR_STOP=1", "-At"]
        for key, value in variables.items():
            args += ["-v", f"{key}={value}"]
        if statement is not None:
            args += ["-c", statement]
        return self.compose(*args, capture=True, stdin=script).strip()

    def builder_script(self, script, *args, capture=False):
        """Run one of the Builder's operator scripts inside its container, as an operator would."""
        return self.compose("exec", "-T", "builder", "npx", "tsx", "scripts/" + script, *args, capture=capture)

    def running(self):
        return set(self.compose("ps", "--services", "--status", "running", capture=True).split())

    def stop(self, *services):
        self.compose("stop", *services)

    def start(self, *services):
        self.compose("start", *services)

    def wait_for_table(self, table, timeout=180):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.sql(f"SELECT to_regclass('public.{table}')") == table:
                return
            time.sleep(1)
        raise RuntimeError(f"Builder migrations did not create {table} within {timeout}s")
