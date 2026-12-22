import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const DMZ = join(process.cwd(), "docker/signer-dmz");
const LIMITS = join(DMZ, "scripts/signer-limits.sh");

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

test("SIGNER_DEPOSIT_MULTIPLIER becomes go-livepeer's -depositMultiplier", () => {
  for (const value of ["1", "30", "999999999"]) {
    const run = limitArgs(value);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), `-depositMultiplier=${value}`);
  }
});

test("unset or empty passes no flag and says so", () => {
  for (const value of [undefined, ""]) {
    const run = limitArgs(value);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /SIGNER_DEPOSIT_MULTIPLIER is unset/);
  }
});

test("an unusable multiplier is refused, never treated as no limit", () => {
  for (const value of ["0", "030", "-5", "1.5", "3e2", "abc", "30 -maxTotalEV=9", "1000000000", " "]) {
    const run = limitArgs(value);
    assert.notEqual(run.status, 0, `accepted ${JSON.stringify(value)}`);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /must be a whole number/);
  }
});

test("the signer starts with the limit, and does not start on an unusable one", (t) => {
  const started = runSignerEntrypoint(t, "30");
  assert.equal(started.status, 0, started.stderr);
  assert.ok(started.stdout.split("\n").includes("-depositMultiplier=30"), started.stdout);

  const refused = runSignerEntrypoint(t, "none");
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, "", "livepeer was not run");
});

test("the DMZ entrypoint applies the limit before it starts livepeer, and both images ship the script", () => {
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
