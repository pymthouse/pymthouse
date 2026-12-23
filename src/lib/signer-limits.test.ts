import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The livepeer/node signer (deploy/builder/signer) is the one that stays. The docker/signer-dmz tests go with it.
const NODE_SIGNER = join(process.cwd(), "deploy/builder/signer");
const DMZ = join(process.cwd(), "docker/signer-dmz");
const LIMITS = join(DMZ, "scripts/signer-limits.sh");

/**
 * Runs the livepeer/node signer's entrypoint with its absolute paths moved to a temp dir and its child processes stubbed,
 * and prints the configuration it wrote, parsed, once it would start the signer.
 */
const RUN_NODE_ENTRYPOINT = `
import json, os, pathlib, sys, tomllib, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import entrypoint
root = pathlib.Path(sys.argv[2])
for made in ("run", "data", "etc"):
    (root / made).mkdir()
entrypoint.Path = lambda path: root / str(path).lstrip("/")
entrypoint.subprocess = types.SimpleNamespace(run=lambda *a, **k: types.SimpleNamespace(returncode=0))
def started(_path, args):
    config = tomllib.loads((root / "etc/signer.toml").read_text())
    print("CONFIG " + json.dumps(config))
    raise SystemExit(0)
entrypoint.os.execv = started
entrypoint.main()
`;

function runNodeSigner(t: { after: (fn: () => void) => void }, multiplier: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "node-signer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const account = `0x${"ab".repeat(20)}`;
  const run = spawnSync("python3", ["-c", RUN_NODE_ENTRYPOINT, NODE_SIGNER, dir], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SIGNER_ACCOUNT: account,
      SIGNER_KEYSTORE_JSON: JSON.stringify({ address: account.slice(2) }),
      SIGNER_KEYSTORE_PASSWORD: "test",
      SIGNER_RPC_URL: "http://127.0.0.1:1",
      BATTERIES_PRIVATE_HOST: "batteries.internal",
      WEBHOOK_TOKEN: "a".repeat(64),
      KAFKA_PRODUCER_TOKEN: "b".repeat(64),
      ...(multiplier === undefined ? {} : { SIGNER_DEPOSIT_MULTIPLIER: multiplier }),
    } as unknown as NodeJS.ProcessEnv,
  });
  const config = /^CONFIG (.*)$/m.exec(run.stdout)?.[1];
  return { ...run, config: config ? (JSON.parse(config) as Record<string, unknown>) : null };
}

test("livepeer/node signer: SIGNER_DEPOSIT_MULTIPLIER is written as DepositMultiplier", (t) => {
  for (const value of ["1", "100", "999999999"]) {
    const run = runNodeSigner(t, value);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.config?.DepositMultiplier, Number(value));
    assert.equal(run.config?.MaxTicketEV, "3000000000000", "the other limits are unchanged");
  }
});

test("livepeer/node signer: unset writes no limit and says so", (t) => {
  for (const value of [undefined, ""]) {
    const run = runNodeSigner(t, value);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.config && !("DepositMultiplier" in run.config));
    assert.match(run.stdout, /SIGNER_DEPOSIT_MULTIPLIER is unset/);
  }
});

test("livepeer/node signer: an unusable multiplier stops the start", (t) => {
  for (const value of ["0", "030", "-5", "1.5", "3e2", "abc", "30\nMaxTicketEV = 9", "1000000000", " ", "100\n"]) {
    const run = runNodeSigner(t, value);
    assert.notEqual(run.status, 0, `accepted ${JSON.stringify(value)}`);
    assert.equal(run.config, null, "the signer was not started");
    assert.match(run.stderr, /SIGNER_DEPOSIT_MULTIPLIER must be a whole number/);
  }
});

function limitArgs(multiplier: string | undefined) {
  return spawnSync("sh", ["-euc", `. "${LIMITS}"; signer_limit_args`], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...(multiplier === undefined ? {} : { SIGNER_DEPOSIT_MULTIPLIER: multiplier }),
    } as unknown as NodeJS.ProcessEnv,
  });
}

/** Run the plain signer entrypoint with its container paths moved to a temp dir and a stub livepeer. */
function runSignerEntrypoint(t: { after: (fn: () => void) => void }, multiplier: string) {
  const dir = mkdtempSync(join(tmpdir(), "signer-limits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const livepeer = join(dir, "livepeer");
  writeFileSync(livepeer, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(livepeer, 0o755);
  const script = join(dir, "entrypoint.sh");
  writeFileSync(
    script,
    readFileSync(join(DMZ, "livepeer-signer-entrypoint.sh"), "utf8")
      .replaceAll("/opt/pymthouse/scripts/signer-limits.sh", LIMITS)
      .replaceAll("/usr/local/bin/livepeer", livepeer)
      .replaceAll("/data", dir),
  );
  return spawnSync("sh", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SIGNER_NETWORK: "offchain",
      SIGNER_PORT: "8081",
      ETH_RPC_URL: "http://127.0.0.1:1",
      SIGNER_REMOTE_DISCOVERY: "0",
      SIGNER_DEPOSIT_MULTIPLIER: multiplier,
    } as unknown as NodeJS.ProcessEnv,
  });
}

test("go-livepeer signer (interim): SIGNER_DEPOSIT_MULTIPLIER becomes go-livepeer's -depositMultiplier", () => {
  for (const value of ["1", "30", "999999999"]) {
    const run = limitArgs(value);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), `-depositMultiplier=${value}`);
  }
});

test("go-livepeer signer (interim): unset or empty passes no flag and says so", () => {
  for (const value of [undefined, ""]) {
    const run = limitArgs(value);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /SIGNER_DEPOSIT_MULTIPLIER is unset/);
  }
});

test("go-livepeer signer (interim): an unusable multiplier is refused, never treated as no limit", () => {
  for (const value of ["0", "030", "-5", "1.5", "3e2", "abc", "30 -maxTotalEV=9", "1000000000", " "]) {
    const run = limitArgs(value);
    assert.notEqual(run.status, 0, `accepted ${JSON.stringify(value)}`);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /must be a whole number/);
  }
});

test("go-livepeer signer (interim): it starts with the limit, and does not start on an unusable one", (t) => {
  const started = runSignerEntrypoint(t, "30");
  assert.equal(started.status, 0, started.stderr);
  assert.ok(started.stdout.split("\n").includes("-depositMultiplier=30"), started.stdout);

  const refused = runSignerEntrypoint(t, "none");
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, "", "livepeer was not run");
});

test("go-livepeer signer (interim): the DMZ entrypoint applies the limit before it starts livepeer, and both images ship the script", () => {
  const entrypoint = readFileSync(join(DMZ, "entrypoint.sh"), "utf8");
  const applied = entrypoint.indexOf('_limit_args="$(signer_limit_args)" || exit 1\n  ARGS="$ARGS $_limit_args"');
  assert.ok(applied > 0);
  assert.ok(applied < entrypoint.indexOf("/usr/local/bin/livepeer $ARGS &"));
  for (const file of ["Dockerfile", "Dockerfile.signer"]) {
    assert.match(
      readFileSync(join(DMZ, file), "utf8"),
      /COPY docker\/signer-dmz\/scripts\/signer-limits\.sh \/opt\/pymthouse\/scripts\/signer-limits\.sh/,
    );
  }
});
