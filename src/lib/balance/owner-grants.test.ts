import assert from "node:assert/strict";
import test from "node:test";

import type { M4Grant, M4Result } from "@/lib/clearinghouse/m4-client";
import { isDisplayableGrant, sidebarGrantLines } from "@/lib/balance/owner-grant-view";
import { readOwnerGrants, type AppTenantRef } from "@/lib/balance/owner-grants";

/** Staging's sandbox grant on 2026-12-06: $95 paid in by end users, nearly all still in their allocations. */
const DEMO = { id: "app_demo", name: "Enterprise Demo" };
const AGENTS = { id: "app_agents", name: "Agents" };

const SANDBOX: M4Grant = {
  tenantId: "t_sandbox",
  status: "active",
  totalUsdMicros: 95_000_000n,
  unallocatedUsdMicros: 0n,
  spentUsdMicros: 44_335n,
  allocatedUnspentUsdMicros: 94_955_665n,
};

function deps(tenants: AppTenantRef[], grants: Record<string, M4Result<M4Grant>>) {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      tenants: async () => tenants,
      m4: {
        getGrant: (tenantId: string) => {
          asked.push(tenantId);
          // A tenant with no answer listed never answers.
          return tenantId in grants ? Promise.resolve(grants[tenantId]) : new Promise<M4Result<M4Grant>>(() => {});
        },
      },
      deadlineMs: 20,
    },
  };
}

test("an owner without a tenant has no grant and costs no clearinghouse call", async () => {
  const { deps: d, asked } = deps([], {});
  assert.deepEqual(await readOwnerGrants("owner_1", d), []);
  assert.deepEqual(asked, []);
});

test("each app's grant is read per plane, live first, with what is held split into allotted and unallotted", async () => {
  const { deps: d } = deps(
    [
      { app: DEMO, livemode: false, tenantId: "t_sandbox" },
      { app: DEMO, livemode: true, tenantId: "t_live" },
    ],
    {
      t_sandbox: { kind: "applied", value: { ...SANDBOX, unallocatedUsdMicros: 2_000_000n } },
      t_live: { kind: "transient", detail: "M4 unreachable" },
    },
  );
  const reads = await readOwnerGrants("owner_1", d);
  assert.deepEqual(reads, [
    { app: DEMO, plane: "live", kind: "unavailable" },
    {
      app: DEMO,
      plane: "sandbox",
      kind: "ok",
      grant: {
        status: "active",
        heldUsdMicros: "96955665",
        paidInUsdMicros: "95000000",
        spentUsdMicros: "44335",
        allottedUsdMicros: "94955665",
        unallottedUsdMicros: "2000000",
      },
    },
  ]);
});

test("a grant is shown once it was funded, and an unreadable one is shown as unavailable, never $0", async () => {
  const { deps: d } = deps([{ app: DEMO, livemode: true, tenantId: "t_live" }], {
    t_live: {
      kind: "applied",
      value: { ...SANDBOX, totalUsdMicros: 0n, spentUsdMicros: 0n, allocatedUnspentUsdMicros: 0n },
    },
  });
  const [empty] = await readOwnerGrants("owner_1", d);
  assert.equal(isDisplayableGrant(empty), false);
  assert.equal(isDisplayableGrant({ app: DEMO, plane: "live", kind: "unavailable" }), true);
  const { deps: funded } = deps([{ app: DEMO, livemode: false, tenantId: "t_sandbox" }], {
    t_sandbox: { kind: "applied", value: SANDBOX },
  });
  assert.equal(isDisplayableGrant((await readOwnerGrants("owner_1", funded))[0]), true);
});

test("a plane that doesn't answer in time is unavailable, and the other plane still shows", async () => {
  const { deps: d } = deps(
    [
      { app: DEMO, livemode: true, tenantId: "t_live" },
      { app: DEMO, livemode: false, tenantId: "t_sandbox" },
    ],
    { t_sandbox: { kind: "applied", value: SANDBOX } },
  );
  const reads = await readOwnerGrants("owner_1", d);
  assert.deepEqual(
    reads.map((r) => [r.plane, r.kind]),
    [
      ["live", "unavailable"],
      ["sandbox", "ok"],
    ],
  );
});

test("the sidebar shows each funded grant it could read, live first, and leaves out an unreadable one", async () => {
  const { deps: d } = deps(
    [
      { app: DEMO, livemode: false, tenantId: "t_sandbox" },
      { app: DEMO, livemode: true, tenantId: "t_live" },
      { app: DEMO, livemode: true, tenantId: "t_empty" },
    ],
    {
      t_sandbox: { kind: "applied", value: SANDBOX },
      t_live: { kind: "transient", detail: "M4 unreachable" },
    },
  );
  const reads = await readOwnerGrants("owner_1", d);
  assert.deepEqual(sidebarGrantLines(reads), [{ plane: "sandbox", heldUsdMicros: "94955665" }]);
  assert.deepEqual(
    sidebarGrantLines([
      {
        app: DEMO,
        plane: "live",
        kind: "ok",
        grant: {
          status: "active",
          heldUsdMicros: "0",
          paidInUsdMicros: "0",
          spentUsdMicros: "0",
          allottedUsdMicros: "0",
          unallottedUsdMicros: "0",
        },
      },
    ]),
    [],
  );
});

test("an owner's apps each have their own grant: listed per app, summed per plane in the sidebar", async () => {
  const { deps: d } = deps(
    [
      { app: DEMO, livemode: false, tenantId: "t_demo" },
      { app: AGENTS, livemode: false, tenantId: "t_agents" },
    ],
    {
      t_demo: { kind: "applied", value: SANDBOX },
      t_agents: { kind: "applied", value: { ...SANDBOX, tenantId: "t_agents", allocatedUnspentUsdMicros: 5_000_000n } },
    },
  );
  const reads = await readOwnerGrants("owner_1", d);
  assert.deepEqual(
    reads.map((r) => [r.app.name, r.plane]),
    [
      ["Agents", "sandbox"],
      ["Enterprise Demo", "sandbox"],
    ],
  );
  assert.deepEqual(sidebarGrantLines(reads), [{ plane: "sandbox", heldUsdMicros: "99955665" }]);
});

test("the sidebar leaves out a plane when any of its grants can't be read, so it never shows too little", async () => {
  const { deps: d } = deps(
    [
      { app: DEMO, livemode: false, tenantId: "t_demo" },
      { app: AGENTS, livemode: false, tenantId: "t_agents" },
    ],
    {
      t_demo: { kind: "applied", value: SANDBOX },
      t_agents: { kind: "transient", detail: "M4 unreachable" },
    },
  );
  assert.deepEqual(sidebarGrantLines(await readOwnerGrants("owner_1", d)), []);
});
