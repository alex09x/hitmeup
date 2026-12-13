/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent catalog of a machine (hitmeup-server tests/worker_agents.rs,
// worker_agents/names.rs and arguments.rs).

import { expect, test } from "bun:test";
import {
  ACP,
  agent,
  agentsPath,
  at,
  create,
  IMPORT,
  machineOf,
  named,
  sessionOf,
} from "./catalog.ts";
import { expectError, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";

test("the owner edits agents and others are refused", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [foreign] = login(s, "foreign");
  const m = await machineOf(s, owner, 21);
  const empty = await ok(call(s, "GET", agentsPath(m), owner));
  expect([empty.rev, empty.agents, empty.worker_id]).toEqual([0, [], m.id]);
  // Nobody else reads or changes it, whatever they send.
  const body = at(0, agent("claude-code", ACP, []));
  const one = agentsPath(m, "/claude-code");
  const refused: [string, string, unknown][] = [
    ["GET", agentsPath(m), undefined],
    ["POST", agentsPath(m), body],
    ["PUT", one, body],
    ["DELETE", `${one}?if_rev=0`, undefined],
    ["PATCH", agentsPath(m), { if_rev: 0, order: [] }],
  ];
  for (const [method, path, b] of refused)
    expect((await call(s, method, path, foreign, b)).status).toBe(403);
  const unknown = "/v1/me/workers/01ARZ3NDEKTSV4RRFFQ69G5FAV/agents";
  expect((await call(s, "POST", unknown, owner, body)).status).toBe(403);
  const machine = await sessionOf(s, m);
  for (const [method, path, b] of refused)
    expect((await call(s, method, path, machine, b)).status).toBe(401);
  // Create two; each change is a new revision, a new agent goes last.
  let c = await ok(call(s, "POST", agentsPath(m), owner, body));
  expect(c.rev).toBe(1);
  expect(named(c, "claude-code").position).toBe(0);
  const codex = {
    name: "codex",
    command: { program: "/opt/bin/codex-acp" },
    family: "openai",
    description: "Reviews code.",
    enabled: true,
  };
  c = await create(s, m, owner, c.rev, codex);
  expect(c.rev).toBe(2);
  const added = named(c, "codex");
  expect([added.position, added.protocol, added.efforts]).toEqual([
    1,
    "acp",
    ["low", "medium", "high"],
  ]);
  expect(
    (await call(s, "POST", agentsPath(m), owner, at(c.rev, agent("codex", ACP, [])))).status,
  ).toBe(400);
  // Models, prices, efforts and the threshold of one agent.
  const edit = {
    ...agent("claude-code", ACP, []),
    models: [
      { id: "sonnet", enabled: true, price: { input_usd: 2.5, output_usd: 12.0 } },
      { id: "opus", enabled: false, description: "deep" },
    ],
    efforts: ["medium", "high"],
    weekly_threshold: 0.25,
    review_weekly_threshold: 0.08,
  };
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  const a = named(c, "claude-code");
  const models = a.models as Json[];
  expect((models[1] as Json).id).toBe("opus");
  expect(((models[0] as Json).price as Json).input_usd).toBe(2.5);
  expect([a.efforts, a.weekly_threshold, a.position]).toEqual([["medium", "high"], 0.25, 0]);
  expect(a.review_weekly_threshold).toBe(0.08);
  // Order and limits of parallel Runs.
  const p = {
    if_rev: c.rev,
    order: ["codex", "claude-code"],
    concurrency: { total: 3, per_agent: { codex: 1 } },
  };
  c = await ok(call(s, "PATCH", agentsPath(m), owner, p));
  expect(named(c, "claude-code").review_weekly_threshold).toBe(0.08);
  expect(named(c, "codex").review_weekly_threshold).toBeUndefined();
  expect([named(c, "codex").position, named(c, "claude-code").position]).toEqual([0, 1]);
  expect(((c.agents as Json[])[0] as Json).name).toBe("codex");
  expect(c.concurrency).toEqual({ total: 3, per_agent: { codex: 1 } });
  for (const bad of [
    { if_rev: c.rev, order: ["codex"] },
    { if_rev: c.rev, order: ["codex", "codex"] },
    { if_rev: c.rev, concurrency: { total: 0 } },
    { if_rev: c.rev, concurrency: { total: 2, per_agent: { gone: 1 } } },
    { if_rev: c.rev },
  ]) {
    expect((await call(s, "PATCH", agentsPath(m), owner, bad)).status).toBe(400);
  }
  // A rename keeps the agent's limit; a bad agent is refused.
  const { digest: _d, approval: _a, command_rev: _r, position: _p, ...renamed } = named(c, "codex");
  c = await ok(
    call(s, "PUT", agentsPath(m, "/codex"), owner, at(c.rev, { ...renamed, name: "codex-acp" })),
  );
  expect((c.concurrency as Json).per_agent).toEqual({ "codex-acp": 1 });
  for (const bad of [agent("sh", "/bin/sh", ["-c"]), agent("k", ACP, ["--api-key=sk-123"])]) {
    expect((await call(s, "POST", agentsPath(m), owner, at(c.rev, bad))).status).toBe(400);
  }
  const nobody = at(c.rev, agent("nobody", ACP, []));
  expect((await call(s, "PUT", agentsPath(m, "/nobody"), owner, nobody)).status).toBe(404);
  // A stale revision changes nothing.
  const stale = Number(c.rev) - 1;
  await expectError(
    await call(s, "POST", agentsPath(m), owner, at(stale, agent("late", ACP, []))),
    409,
    "work.stale",
  );
  await expectError(await call(s, "DELETE", `${one}?if_rev=${stale}`, owner), 409, "work.stale");
  const late = { if_rev: stale, order: ["claude-code", "codex-acp"] };
  await expectError(await call(s, "PATCH", agentsPath(m), owner, late), 409, "work.stale");
  expect(await ok(call(s, "GET", agentsPath(m), owner))).toEqual(c);
  // Delete: the agent and its limit go.
  c = await ok(call(s, "DELETE", `${agentsPath(m, "/codex-acp")}?if_rev=${c.rev}`, owner));
  expect((c.agents as Json[]).length).toBe(1);
  expect(((c.agents as Json[])[0] as Json).position).toBe(0);
  expect(c.concurrency).toEqual({ total: 3 });
});

test("the machine reads only its own catalog", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [foreign] = login(s, "foreign");
  const a = await machineOf(s, owner, 24);
  const b = await machineOf(s, owner, 25);
  const f = await machineOf(s, foreign, 26);
  const c = await create(s, a, owner, 0, agent("claude-code", ACP, []));
  const read = "/v1/worker/agents";
  const [sa, sb, sf] = [await sessionOf(s, a), await sessionOf(s, b), await sessionOf(s, f)];
  const own = await ok(call(s, "GET", read, sa));
  expect(own).toEqual(c);
  expect(own.worker_id).toBe(a.id);
  expect(named(own, "claude-code").approval).toBe("awaiting");
  for (const [token, id] of [
    [sb, b.id],
    [sf, f.id],
  ] as const) {
    const other = await ok(call(s, "GET", read, token));
    expect([other.worker_id, other.agents]).toEqual([id, []]);
  }
  for (const token of ["", owner, "hmu_w_not-a-session"]) {
    const r = await s.send(read, {
      headers:
        token === ""
          ? { "Hmu-Version": "1" }
          : { "Hmu-Version": "1", authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(401);
  }
  expect((await call(s, "DELETE", `/v1/me/workers/${a.id}`, owner)).status).toBe(204);
  expect((await call(s, "GET", read, sa)).status).toBe(401);
  expect((await call(s, "GET", agentsPath(a), owner)).status).toBe(403);
});

/** What the page's `encodeURIComponent` leaves of a name. */
const segment = (name: string) => encodeURIComponent(name);
const NAMES = [
  "a.b",
  "-x",
  "_y",
  "A1",
  "9",
  "__proto__",
  "constructor",
  "toString",
  "x.y.z",
  "...",
];

test("names that fold into a path are refused and the rest work everywhere", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 41);
  const machine = await sessionOf(s, m);
  let c = await ok(call(s, "GET", agentsPath(m), owner));
  // `.` and `..` would never reach their agent; a blank around a name makes it another name.
  for (const bad of [
    ".",
    "..",
    "a/b",
    "a b",
    "",
    "é",
    " agent",
    "agent ",
    " agent ",
    "\tagent",
    "agent\n",
  ]) {
    expect(
      (await call(s, "POST", agentsPath(m), owner, at(c.rev, agent(bad, ACP, [])))).status,
    ).toBe(400);
    const limits = { total: 1, per_agent: { [bad]: 1 } };
    expect(
      (await call(s, "PATCH", agentsPath(m), owner, { if_rev: c.rev, concurrency: limits })).status,
    ).toBe(400);
  }
  const ok1 = { ...agent("ok", ACP, []), position: 0, protocol: "acp" };
  const from1 = { agents: [ok1], concurrency: { total: 1, per_agent: { "..": 1 } } };
  const r = await call(s, "POST", IMPORT, machine, from1);
  expect(r.status >= 400 && r.status < 500).toBe(true);
  // The machine brings agents of every valid name, each with its own limit.
  const agents = NAMES.map((n, i) => ({ ...agent(n, ACP, []), position: i, protocol: "acp" }));
  const per = Object.fromEntries(NAMES.map((n) => [n, 1]));
  c = await ok(
    call(s, "POST", IMPORT, machine, { agents, concurrency: { total: 2, per_agent: per } }),
  );
  for (const n of NAMES) expect(((c.concurrency as Json).per_agent as Json)[n]).toBe(1);
  for (const [i, n] of NAMES.entries()) {
    const one = agentsPath(m, `/${segment(n)}`);
    // Edit: the whole agent over the path of its name.
    c = await ok(
      call(s, "PUT", one, owner, at(c.rev, { ...agent(n, ACP, []), description: `Agent ${i}.` })),
    );
    expect(named(c, n).description).toBe(`Agent ${i}.`);
    // Limit: the number saves under the name.
    const limits = {
      total: 2,
      per_agent: { ...((c.concurrency as Json).per_agent as Json), [n]: 3 + i },
    };
    c = await ok(call(s, "PATCH", agentsPath(m), owner, { if_rev: c.rev, concurrency: limits }));
    expect(((c.concurrency as Json).per_agent as Json)[n]).toBe(3 + i);
    // Check: reaches the agent and is taken (its command is approved).
    const digest = named(c, n).digest;
    expect((await call(s, "POST", `${one}/checks`, owner, { digest })).status).toBe(201);
  }
  // Delete each, and the limit goes with it.
  for (const n of NAMES) {
    c = await ok(call(s, "DELETE", `${agentsPath(m, `/${segment(n)}`)}?if_rev=${c.rev}`, owner));
    expect((c.agents as Json[]).every((a) => a.name !== n)).toBe(true);
    expect(Object.hasOwn(((c.concurrency as Json).per_agent ?? {}) as Json, n)).toBe(false);
  }
  // A new agent of such a name also takes its limit at once.
  c = await create(s, m, owner, c.rev, agent("__proto__", ACP, []));
  const p = { if_rev: c.rev, concurrency: { total: 1, per_agent: { __proto__: 5 } } };
  const raw = JSON.stringify(p).replace('"per_agent":{}', '"per_agent":{"__proto__":5}');
  const sent = await s.send(agentsPath(m), {
    method: "PATCH",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${owner}`,
      "content-type": "application/json",
    },
    body: raw,
  });
  c = await ok(Promise.resolve(sent));
  expect(JSON.stringify((c.concurrency as Json).per_agent)).toBe('{"__proto__":5}');
});

test("the web sets option values and refuses secrets", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 31);
  const machine = await sessionOf(s, m);
  // The machine's own files may give an option a value.
  const a = {
    ...agent("claude-code", ACP, ["--model", "sonnet", "--quiet"]),
    position: 0,
    protocol: "acp",
  };
  let c = await ok(
    call(s, "POST", IMPORT, machine, { agents: [a], concurrency: { total: 1, per_agent: {} } }),
  );
  // Editing the agent keeps them; a bare option or a blank one may be added.
  const one = agentsPath(m, "/claude-code");
  const kept = agent("claude-code", ACP, ["--model", "sonnet", "--quiet", "-v", ""]);
  c = await ok(call(s, "PUT", one, owner, at(c.rev, kept)));
  expect((named(c, "claude-code").command as Json).args).toEqual([
    "--model",
    "sonnet",
    "--quiet",
    "-v",
    "",
  ]);
  // A value under an option that does not say secret is not guessed at.
  for (const args of [
    ["--model", "opus"],
    ["--model=opus", "--x=1"],
    ["--foo", "hunter2"],
    ["--foo=123456", "--bar=orange"],
    ["--endpoint=https://me:pw@host"],
    ["acp", "--verbose", "agent-full-access", "/srv/a/agent/config.toml"],
    ["-p", "x"],
    ["--monkey", "--keyboard", "--author=me", "--authority", "x"],
    ["--passphrase", "x", "--login=me", "--username", "me"],
  ]) {
    c = await ok(call(s, "PUT", one, owner, at(c.rev, agent("claude-code", ACP, args))));
    expect((named(c, "claude-code").command as Json).args).toEqual(args);
  }
  // A value under an option that says secret (a short one too), or a key, is refused.
  for (const args of [
    ["--client-secret", "x"],
    ["--client-secret=x"],
    ["--model", "sk-proj-123456"],
    ["--token=1"],
    ["--token", "1"],
    ["--API_KEY=1"],
    ["--Auth-Token", "1"],
    ["--profile=Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"],
    ["--foo", "ghp_x"],
    ["AKIAIOSFODNN7EXAMPLE"],
    ["--password=x"],
    ["--auth_token", "x"],
    ["--passwd", "x"],
    ["--credential=1"],
    ["--bearer", "1"],
    ["Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"],
    ["xoxb-1"],
  ]) {
    for (const [method, path, name] of [
      ["PUT", one, "claude-code"],
      ["POST", agentsPath(m), "other"],
    ] as const) {
      const r = await call(s, method, path, owner, at(c.rev, agent(name, ACP, args)));
      expect(r.status).toBe(400);
      expect(await r.text()).toContain("argument");
    }
  }
  // Nothing of it was kept.
  expect(((await ok(call(s, "GET", agentsPath(m), owner))).agents as Json[]).length).toBe(1);
});

test("what the machine already had stays when the web edits the rest", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 33);
  const machine = await sessionOf(s, m);
  const a = { ...agent("claude-code", ACP, ["--foo", "hunter2"]), position: 0, protocol: "acp" };
  let c = await ok(
    call(s, "POST", IMPORT, machine, { agents: [a], concurrency: { total: 1, per_agent: {} } }),
  );
  const one = agentsPath(m, "/claude-code");
  const edit = {
    ...agent("claude-code", ACP, ["--foo", "hunter2"]),
    description: "Builds and fixes code.",
  };
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  expect((named(c, "claude-code").command as Json).args).toEqual(["--foo", "hunter2"]);
  // A secret added in the same edit is refused, and the reason says what to do instead.
  const r = await call(
    s,
    "PUT",
    one,
    owner,
    at(c.rev, agent("claude-code", ACP, ["--foo", "hunter2", "--token=1"])),
  );
  expect(r.status).toBe(400);
  expect(await r.text()).toContain("signs in itself on the machine");
});

test("efforts all switched off read back as none", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 32);
  const c = await ok(
    call(s, "POST", agentsPath(m), owner, at(0, { ...agent("codex", ACP, []), efforts: [] })),
  );
  expect(named(c, "codex").efforts).toEqual([]);
  expect(named(await ok(call(s, "GET", agentsPath(m), owner)), "codex").efforts).toEqual([]);
});
