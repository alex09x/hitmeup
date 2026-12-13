/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection checks of a machine's agents (hitmeup-server
// tests/worker_agents/checks.rs): asked by the owner, taken once by the
// machine, shown live; an untaken check expires; the models found join the
// agent's list.

import { expect, test } from "bun:test";
import { sweepOnce } from "../src/ticks.ts";
import {
  ACP,
  agent,
  agentsPath,
  at,
  create,
  type Machine,
  machineOf,
  named,
  sessionOf,
} from "./catalog.ts";
import { open } from "./feed.ts";
import { expectError, type TestServer, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";

const TAKE = "/v1/worker/agent-checks/take";

/** A machine with one agent approved on it: the machine, its session, the catalog. */
async function approved(
  s: TestServer,
  owner: string,
  seed: number,
  body: Json = agent("claude-code", ACP, []),
): Promise<[Machine, string, Json]> {
  const m = await machineOf(s, owner, seed);
  const c0 = await create(s, m, owner, 0, body);
  const machine = await sessionOf(s, m);
  const c = await ok(
    call(s, "POST", "/v1/worker/agents/claude-code/approve", machine, {
      digest: named(c0, "claude-code").digest,
    }),
  );
  expect(named(c, "claude-code").approval).toBe("approved");
  return [m, machine, c];
}

const ask = (s: TestServer, m: Machine, owner: string, c: Json) =>
  call(s, "POST", agentsPath(m, "/claude-code/checks"), owner, {
    digest: named(c, "claude-code").digest,
  });

const answer = (models: string[]) => ({
  answered: true,
  version: "0.9.1",
  models: models.map((id) => ({ id })),
  efforts: ["low", "high"],
});

const catalog = (s: TestServer, m: Machine, owner: string) =>
  ok(call(s, "GET", agentsPath(m), owner));
const checkPath = (id: unknown) => `/v1/worker/agent-checks/${String(id)}`;
const claudeChecks = (v: Json) => (v.checks as Json)["claude-code"] as Json;

test("a check is taken once and its result is shown live", async () => {
  const s = testServer();
  const [owner, ownerId] = login(s, "owner");
  const [m, machine, c] = await approved(s, owner, 31);
  const live = await open(s, ownerId);
  // Asked: a new check, told to open pages; asking again gives the same.
  const r = await ask(s, m, owner, c);
  expect(r.status).toBe(201);
  const made = (await r.json()) as Json;
  expect([made.state, made.agent]).toEqual(["pending", "claude-code"]);
  let f = await live.frame(5000);
  expect([f?.[0], f?.[1].machines]).toEqual(["work", [m.id]]);
  expect((await ok(ask(s, m, owner, c))).id).toBe(made.id);
  let view = await catalog(s, m, owner);
  expect((claudeChecks(view).open as Json).id).toBe(made.id);
  expect(view.rev).toBe(c.rev);
  // Taken once, with the command to start.
  const t = await ok(call(s, "POST", TAKE, machine));
  expect([(t.check as Json).id, (t.check as Json).state]).toEqual([made.id, "taken"]);
  expect(((t.agent as Json).command as Json).program).toBe(ACP);
  expect((await call(s, "POST", TAKE, machine)).status).toBe(204);
  await live.drain(300);
  for (const token of ["", owner]) {
    const res = await s.send(TAKE, {
      method: "POST",
      headers:
        token === ""
          ? { "Hmu-Version": "1" }
          : { "Hmu-Version": "1", authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  }
  // The result: stored, shown, told; the same again changes nothing.
  const path = checkPath(made.id);
  for (const bad of [
    { answered: true, reason: "timeout" },
    { answered: false },
    { answered: true, efforts: ["low", "low"] },
  ]) {
    expect((await call(s, "PUT", path, machine, bad)).status).toBe(400);
  }
  const done = await ok(call(s, "PUT", path, machine, answer(["sonnet"])));
  expect([done.state, (done.result as Json).version]).toEqual(["done", "0.9.1"]);
  f = await live.frame(5000);
  expect([f?.[0], f?.[1].machines]).toEqual(["work", [m.id]]);
  expect(await ok(call(s, "PUT", path, machine, answer(["sonnet"])))).toEqual(done);
  expect(await live.frame(300)).toBeNull();
  await expectError(await call(s, "PUT", path, machine, answer(["opus"])), 409, "work.stale");
  view = await catalog(s, m, owner);
  const last = claudeChecks(view).last as Json;
  expect(last.id).toBe(made.id);
  expect([(last.result as Json).models, (last.result as Json).efforts]).toEqual([
    [{ id: "sonnet" }],
    ["low", "high"],
  ]);
  expect(claudeChecks(view).open).toBeNull();
  expect(
    await ok(call(s, "GET", agentsPath(m, `/claude-code/checks/${String(made.id)}`), owner)),
  ).toEqual(done);
  // A failure is one plain reason; it becomes the agent's last result.
  expect((await ask(s, m, owner, c)).status).toBe(201);
  const t2 = await ok(call(s, "POST", TAKE, machine));
  const failed = await ok(
    call(s, "PUT", checkPath((t2.check as Json).id), machine, {
      answered: false,
      reason: "program_missing",
    }),
  );
  expect(failed.reason).toBe("The program is not on the machine.");
  view = await catalog(s, m, owner);
  expect((claudeChecks(view).last as Json).id).toBe((t2.check as Json).id);
});

test("a command awaiting approval is not checked", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [foreign] = login(s, "foreign");
  const m = await machineOf(s, owner, 32);
  let c = await create(s, m, owner, 0, agent("claude-code", ACP, []));
  expect(named(c, "claude-code").approval).toBe("awaiting");
  const e = await expectError(await ask(s, m, owner, c), 409, "agent.awaiting_approval");
  expect(String((e.error as Json).message)).toContain("waiting for approval on the machine");
  expect((await catalog(s, m, owner)).checks).toEqual({});
  const machine = await sessionOf(s, m);
  expect((await call(s, "POST", TAKE, machine)).status).toBe(204);
  // Another account, an unknown agent, an old digest.
  expect((await ask(s, m, foreign, c)).status).toBe(403);
  const digest = named(c, "claude-code").digest;
  expect((await call(s, "POST", agentsPath(m, "/nobody/checks"), owner, { digest })).status).toBe(
    404,
  );
  c = await ok(call(s, "POST", "/v1/worker/agents/claude-code/approve", machine, { digest }));
  const pending = (await (await ask(s, m, owner, c)).json()) as Json;
  expect(pending.state).toBe("pending");
  const c2 = await ok(
    call(
      s,
      "PUT",
      agentsPath(m, "/claude-code"),
      owner,
      at(c.rev, agent("claude-code", ACP, ["--verbose"])),
    ),
  );
  await expectError(await ask(s, m, owner, c), 409, "work.stale");
  // The check asked for the old command never runs it.
  expect(c2.checks).toEqual({});
  expect((await call(s, "POST", TAKE, machine)).status).toBe(204);
  const k = await ok(
    call(s, "GET", agentsPath(m, `/claude-code/checks/${String(pending.id)}`), owner),
  );
  expect(k.state).toBe("expired");
  expect(String(k.reason)).toContain("command changed");
  // The changed command waits again: refused with the same reason.
  await expectError(await ask(s, m, owner, c2), 409, "agent.awaiting_approval");
});

test("an untaken or unanswered check expires with a reason", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [m, machine0, c] = await approved(s, owner, 33);
  let made = (await (await ask(s, m, owner, c)).json()) as Json;
  // Nobody took it in two minutes: the sweep ends it.
  s.clock.advance(2 * 60_000 + 1);
  sweepOnce(s.state);
  const k = await ok(
    call(s, "GET", agentsPath(m, `/claude-code/checks/${String(made.id)}`), owner),
  );
  expect(k.state).toBe("expired");
  expect(String(k.reason).startsWith("No machine took this check")).toBe(true);
  expect((claudeChecks(await catalog(s, m, owner)).last as Json).id).toBe(made.id);
  expect((await call(s, "POST", TAKE, machine0)).status).toBe(204);
  // Taken and never answered: it expires too, a late result is refused.
  made = (await (await ask(s, m, owner, c)).json()) as Json;
  expect(((await ok(call(s, "POST", TAKE, machine0))).check as Json).id).toBe(made.id);
  s.clock.advance(5 * 60_000 + 1);
  const last = claudeChecks(await catalog(s, m, owner)).last as Json;
  expect([last.id, last.state]).toEqual([made.id, "expired"]);
  expect(String(last.reason)).toContain("sent no result");
  const machine = await sessionOf(s, m);
  await expectError(
    await call(s, "PUT", checkPath(made.id), machine, answer([])),
    409,
    "work.stale",
  );
});

test("applying a check adds only new models, disabled", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [m, machine, c] = await approved(s, owner, 34);
  const apply = agentsPath(m, "/claude-code/models/apply");
  // Nothing to add before a check answered.
  expect((await call(s, "POST", apply, owner, { if_rev: c.rev })).status).toBe(400);
  const made = (await (await ask(s, m, owner, c)).json()) as Json;
  await ok(call(s, "POST", TAKE, machine));
  await ok(call(s, "PUT", checkPath(made.id), machine, answer(["sonnet", "opus", "haiku"])));
  await expectError(
    await call(s, "POST", apply, owner, { if_rev: Number(c.rev) - 1 }),
    409,
    "work.stale",
  );
  let v = await ok(call(s, "POST", apply, owner, { if_rev: c.rev }));
  expect([v.added, v.rev]).toEqual([["opus", "haiku"], Number(c.rev) + 1]);
  const a = named(v, "claude-code");
  expect(a.approval).toBe("approved");
  expect(a.models).toEqual([
    {
      id: "sonnet",
      enabled: true,
      description: "fast",
      price: { input_usd: 3.0, output_usd: 15.0 },
    },
    { id: "opus", enabled: false },
    { id: "haiku", enabled: false },
  ]);
  // An edited model keeps its settings; applying again adds nothing.
  const {
    digest: _d,
    approval: _a,
    command_rev: _r,
    position: _p,
    ...edit
  } = named(v, "claude-code");
  (edit.models as Json[])[1] = {
    id: "opus",
    enabled: true,
    description: "deep",
    price: { input_usd: 15.0, output_usd: 75.0 },
  };
  v = await ok(call(s, "PUT", agentsPath(m, "/claude-code"), owner, at(v.rev, edit)));
  const again = await ok(call(s, "POST", apply, owner, { if_rev: v.rev, check: made.id }));
  expect([again.added, again.rev]).toEqual([[], v.rev]);
  expect(named(again, "claude-code").models).toEqual(named(v, "claude-code").models);
  const unknown = { if_rev: v.rev, check: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
  expect((await call(s, "POST", apply, owner, unknown)).status).toBe(404);
});

/** A catalog agent holding the two Opus models, the newer one the fallback. */
const opuses = (): Json => ({
  ...agent("claude-code", ACP, []),
  fallback_model: "claude-opus-5-5",
  models: [
    { id: "claude-opus-5-5", enabled: true, description: "new" },
    { id: "claude-opus-4-1", enabled: true, description: "old" },
  ],
});

const modelsOf = (v: Json) =>
  Object.fromEntries(
    (named(v, "claude-code").models as Json[]).map((m) => [m.id, [m.enabled, m.gone ?? false]]),
  );

test("applying a check marks the models the agent no longer offers as gone", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [m, machine, c] = await approved(s, owner, 35, opuses());
  const apply = agentsPath(m, "/claude-code/models/apply");
  // The alias opus stands for claude-opus-4-1: the newer model is gone, off, and no longer the fallback.
  let made = (await (await ask(s, m, owner, c)).json()) as Json;
  await ok(call(s, "POST", TAKE, machine));
  const offer = { id: "opus", full: "claude-opus-4-1" };
  await ok(call(s, "PUT", checkPath(made.id), machine, { ...answer([]), models: [offer] }));
  let v = await ok(call(s, "POST", apply, owner, { if_rev: c.rev }));
  expect(v.rev).toBe(Number(c.rev) + 1);
  expect(modelsOf(v)).toEqual({
    "claude-opus-5-5": [false, true],
    "claude-opus-4-1": [true, false],
  });
  expect(named(v, "claude-code").fallback_model).toBeUndefined();
  // A check that lists both again clears the mark, but the model stays off.
  made = (await (await ask(s, m, owner, v)).json()) as Json;
  await ok(call(s, "POST", TAKE, machine));
  await ok(
    call(s, "PUT", checkPath(made.id), machine, answer(["claude-opus-5-5", "claude-opus-4-1"])),
  );
  v = await ok(call(s, "POST", apply, owner, { if_rev: v.rev }));
  expect(modelsOf(v)).toEqual({
    "claude-opus-5-5": [false, false],
    "claude-opus-4-1": [true, false],
  });
});

test("an alias with no known full name matches no versioned model", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [m, machine, c] = await approved(s, owner, 36, opuses());
  const made = (await (await ask(s, m, owner, c)).json()) as Json;
  await ok(call(s, "POST", TAKE, machine));
  await ok(call(s, "PUT", checkPath(made.id), machine, answer(["opus"])));
  const v = await ok(
    call(s, "POST", agentsPath(m, "/claude-code/models/apply"), owner, { if_rev: c.rev }),
  );
  expect(v.added).toEqual(["opus"]);
  expect(modelsOf(v)).toMatchObject({
    "claude-opus-5-5": [false, true],
    "claude-opus-4-1": [false, true],
    opus: [false, false],
  });
});

test("a check that did not answer changes no model", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [m, machine, c] = await approved(s, owner, 37, opuses());
  const apply = agentsPath(m, "/claude-code/models/apply");
  const made = (await (await ask(s, m, owner, c)).json()) as Json;
  await ok(call(s, "POST", TAKE, machine));
  await ok(call(s, "PUT", checkPath(made.id), machine, { answered: false, reason: "timeout" }));
  const r = await call(s, "POST", apply, owner, { if_rev: c.rev, check: made.id });
  expect(r.status).toBe(400);
  const after = await catalog(s, m, owner);
  expect([after.rev, modelsOf(after)]).toEqual([c.rev, modelsOf(c)]);
  expect(named(after, "claude-code").fallback_model).toBe("claude-opus-5-5");
});
