/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits only for a weekly limit carries `limit_wait` on its
// board card: the agents (and providers) it awaits and the first reset, or
// null when none is known. It stays in its column; the note follows each
// machine report and is gone when the machine no longer waits, when another
// machine serving the role may take the work, or when the reset time passed.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson } from "@hitmeup/proto";
import { get } from "./board.ts";
import { ready } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";
import { setup, teamMachine } from "./worker.ts";

const FAR = 4_000_000_000;
const base = ["shape", "build", "review", "queue", "chat"].map((role) => ({
  role,
  recipe: role,
  family: "gpt",
  tool: "codex",
  model: "gpt-6",
}));
const recipes = base;
const wait = (role: string, resets: number | null, agent = "codex-b"): Json => ({
  role,
  agents: [{ agent, provider: "codex", ...(resets === null ? {} : { resets_at: resets }) }],
  ...(resets === null ? {} : { resets_at: resets }),
});

async function served() {
  const t = await team();
  await ready(t);
  const [id, token] = await teamMachine(t.srv, t.alex, 71);
  // The Requests of `shop` are in #ops: the machine serves that group.
  await ok(
    call(t.srv, "PUT", "/v1/projects/shop/worker-team", t.alex, { ...setup(id), group: "ops" }),
  );
  const report = (waits?: Json[]) =>
    call(t.srv, "PUT", "/v1/worker/report", token, {
      recipes,
      templates: [],
      slot: 1,
      active: null,
      ...(waits === undefined ? {} : { waits }),
    });
  const card = async () => {
    const board = await get(t, t.alex, "/board");
    const req = (board.requests as Json[]).find((r) => r.code === "site") as Json;
    return (req.tickets as Json[])[0] as Json;
  };
  return { t, id, token, report, card };
}

test("a waiting Ticket names the awaited agent and the reset, and stays in Ready", async () => {
  const s = await served();
  expect((await s.card()).limit_wait).toBeUndefined();
  expect((await s.report([wait("build", FAR)])).status).toBe(204);
  const c = await s.card();
  expect(c.state).toBe("ready");
  expect(c.limit_wait).toEqual({
    role: "build",
    agents: [{ agent: "codex-b", provider: "codex", resets_at: FAR }],
    resets_at: FAR,
  });
});

test("an unknown reset is null, not absent", async () => {
  const s = await served();
  expect((await s.report([wait("build", null)])).status).toBe(204);
  const w = (await s.card()).limit_wait as Json;
  expect(w.resets_at).toBeNull();
  expect((w.agents as Json[])[0]?.resets_at).toBeNull();
});

test("the note updates with the report and clears when the wait ends", async () => {
  const s = await served();
  await s.report([wait("build", FAR)]);
  await s.report([wait("build", FAR - 100, "codex-c")]);
  const c = await s.card();
  expect(c.state).toBe("ready");
  expect(c.limit_wait).toEqual({
    role: "build",
    agents: [{ agent: "codex-c", provider: "codex", resets_at: FAR - 100 }],
    resets_at: FAR - 100,
  });
  // A wait for another role does not hold a build.
  await s.report([wait("review", FAR)]);
  expect((await s.card()).limit_wait).toBeUndefined();
  await s.report([wait("build", FAR)]);
  expect((await s.card()).limit_wait).toBeDefined();
  await s.report();
  const gone = await s.card();
  expect(gone.limit_wait).toBeUndefined();
  expect(gone.state).toBe("ready");
});

test("a machine of another group neither hides nor restores the wait", async () => {
  const s = await served();
  // An unrelated group (`dev`, its own repository) with a machine that never waits.
  const [id2, token2] = await teamMachine(s.t.srv, s.t.alex, 72);
  const repo = {
    ...(setup(id2).repo as Json),
    name: "other",
    url: "https://example.com/org/other.git",
  };
  const other = { ...setup(id2), group: "dev", repo, template: "go" };
  const checks = [["mitts", "test"]];
  const digest = createHash("sha256")
    .update(canonicalJson({ checks, timeout_s: 600 }))
    .digest("hex");
  const templates = [{ name: "go", checks, timeout_s: 600, digest }];
  // Agents are named by recipe: this machine's roles get names of their own.
  const recipes = base.map((r) => ({ ...r, recipe: `${r.recipe}-dev` }));
  expect(
    (
      await call(s.t.srv, "PUT", "/v1/worker/report", token2, {
        recipes,
        templates,
        slot: 1,
        active: null,
      })
    ).status,
  ).toBe(204);
  await ok(call(s.t.srv, "PUT", "/v1/projects/shop/worker-team", s.t.alex, other));
  const report2 = (waits?: Json[]) =>
    call(s.t.srv, "PUT", "/v1/worker/report", token2, {
      recipes,
      templates,
      slot: 1,
      active: null,
      ...(waits === undefined ? {} : { waits }),
    });
  expect((await report2()).status).toBe(204);
  // The Ticket's own group waits: the free worker of `ops` does not suppress the note.
  await s.report([wait("build", FAR)]);
  expect((await s.card()).limit_wait).toBeDefined();
  // The other group's report changes nothing for this Ticket.
  await report2([wait("build", FAR, "codex-z")]);
  const c = await s.card();
  expect((c.limit_wait as Json).agents).toEqual([
    { agent: "codex-b", provider: "codex", resets_at: FAR },
  ]);
  await report2();
  expect((await s.card()).limit_wait).toBeDefined();
  // And its own group's machine is free again: the note clears.
  await s.report();
  expect((await s.card()).limit_wait).toBeUndefined();
});

test("a reset time that has passed shows no wait", async () => {
  const s = await served();
  await s.report([wait("build", 1_000)]);
  expect((await s.card()).limit_wait).toBeUndefined();
});
