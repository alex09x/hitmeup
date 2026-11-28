/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's team: viewers of its agents, held providers, limits, a
// template switch and live reports (hitmeup-server
// tests/worker_projects/agent_viewers.rs, held.rs, limits.rs, rebind.rs,
// team_live.rs).

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { open } from "./feed.ts";
import { getAuth, type TestServer, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const get = (s: TestServer, token: string, path: string) => ok(getAuth(s, path, token));
const TEAM = "/v1/projects/alpha/worker-team";
const ROLES = ["shape", "build", "review", "queue", "chat"];
const recipes = () =>
  ROLES.map((role) => ({ role, recipe: role, family: "gpt", tool: "codex", model: "gpt-6" }));
const withLimits = (limits: unknown) => ({
  recipes: recipes(),
  templates: [],
  slot: 1,
  active: null,
  running: 0,
  parallel: { max: 2 },
  limits,
});

function member(s: TestServer, pid: string, accountId: string) {
  const a = accountById(s.db, accountId);
  if (a === null) throw new Error("account");
  s.addProjectMember(pid, a, "member");
}

test("a project member sees the machine's agents read only and hears changes", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [mem, memberId] = login(s, "member");
  const [stranger] = login(s, "stranger");
  member(s, await project(s, owner, "alpha"), memberId);
  const [id] = await teamMachine(s, owner, 44);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const agents = `/v1/me/workers/${id}/agents`;
  const codex = {
    if_rev: 0,
    name: "codex",
    command: { program: "/opt/acp/codex-acp" },
    family: "openai",
    description: "Reviews code.",
    enabled: true,
  };
  const made = await ok(call(s, "POST", agents, owner, codex));
  expect((await get(s, owner, "/v1/me/agent-machines")).items).toEqual([
    { id, name: "mac-44", can_edit: true },
  ]);
  const seen = ((await get(s, mem, "/v1/me/agent-machines")).items ?? [])[0] as Json;
  const k = String(seen.id);
  expect(k).not.toBe(id);
  expect(seen.can_edit).toBe(false);
  const catalog = await get(s, mem, `/v1/me/agent-machines/${k}/agents`);
  expect([catalog.can_edit, catalog.worker_id]).toEqual([false, k]);
  const first = (catalog.agents as Json[])[0] as Json;
  expect([first.name, first.approval]).toEqual(["codex", "awaiting"]);
  const own = await get(s, owner, `/v1/me/agent-machines/${id}/agents`);
  expect([own.can_edit, own.rev]).toEqual([true, made.rev]);
  // Read only: the owner's routes stay closed to the member.
  const edit = { ...codex, if_rev: made.rev, enabled: false };
  expect((await call(s, "PUT", `${agents}/codex`, mem, edit)).status).toBe(403);
  // Nobody else sees the machine.
  expect((await get(s, stranger, "/v1/me/agent-machines")).items).toEqual([]);
  for (const path of [`/v1/me/agent-machines/${k}/agents`, `/v1/me/agent-machines/${id}/agents`]) {
    expect((await getAuth(s, path, stranger)).status).toBe(404);
  }
  // A change by the owner reaches the member's open page under the key.
  const st = await open(s, memberId);
  await st.drain(300);
  await ok(call(s, "PUT", `${agents}/codex`, owner, edit));
  const told = await st.frame(5000);
  expect([told?.[0], told?.[1].machines]).toEqual(["work", [k]]);
});

const codexLimit = (roles: string[], paused: boolean, resetsAt: number | null) => {
  const l: Json = {
    tool: "codex",
    left: 0.03,
    read_at: 1_795_000_000,
    threshold: 0.05,
    paused,
    recipes: roles.map((r) => ({ role: r, recipe: r })),
  };
  if (resetsAt !== null) l.resets_at = resetsAt;
  return l;
};

test("a held provider shows with its numbers and the name only for the owner", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [mem, memberId] = login(s, "member");
  member(s, await project(s, owner, "alpha"), memberId);
  await project(s, owner, "beta");
  const [id, token] = await teamMachine(s, owner, 61);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const put = (limits: unknown) => call(s, "PUT", "/v1/worker/report", token, withLimits(limits));
  const held = async (who: string, p: string) => [
    (await get(s, who, `/v1/projects/${p}/board`)).held,
    (await get(s, who, `/v1/projects/${p}/team`)).held,
  ];
  const far = 4_000_000_000;
  // Held, with its reset time: the owner sees the machine's name.
  expect((await put([codexLimit(["build"], true, far)])).status).toBe(204);
  let want = [{ tool: "codex", machine: "mac-61", left: 0.03, threshold: 0.05, resets_at: far }];
  expect(await held(owner, "alpha")).toEqual([want, want]);
  // Another member sees the provider, never the name.
  want = [
    {
      tool: "codex",
      machine: null as unknown as string,
      left: 0.03,
      threshold: 0.05,
      resets_at: far,
    },
  ];
  expect(await held(mem, "alpha")).toEqual([want, want]);
  // A project that is not served by the machine gets no note.
  expect((await held(owner, "beta"))[0]).toEqual([]);
  // Plan and review count too; the reset time may be unknown.
  for (const role of ["shape", "review"]) {
    expect((await put([codexLimit([role], true, null)])).status).toBe(204);
    const note = ((await held(mem, "alpha"))[0] as Json[])[0] as Json;
    expect(note.tool).toBe("codex");
    expect(note.resets_at ?? null).toBeNull();
  }
  // Only chat or Queue uses the provider: no note. Not paused, or reset already: none either.
  for (const limits of [
    [codexLimit(["chat", "queue"], true, far)],
    [codexLimit(["build"], false, far)],
    [codexLimit(["build"], true, 1_000)],
  ]) {
    expect((await put(limits)).status).toBe(204);
    expect(await held(owner, "alpha")).toEqual([[], []]);
  }
});

const limits = () => [
  {
    tool: "codex",
    left: 0.3,
    resets_at: 1_796_000_000,
    read_at: 1_795_000_000,
    threshold: 0.05,
    recipes: [
      { role: "build", recipe: "build" },
      { role: "chat", recipe: "private-chat" },
    ],
  },
];

test("limits are kept, listed and shown on Team without the name", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [mem, memberId] = login(s, "member");
  const [outsider] = login(s, "outsider");
  member(s, await project(s, owner, "alpha"), memberId);
  const [id, token] = await teamMachine(s, owner, 51);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const put = (body: unknown) => call(s, "PUT", "/v1/worker/report", token, body);
  // Out of range: refused, and the old report stays.
  for (const bad of [{ left: 1.5 }, { tool: "gemini" }]) {
    expect((await put(withLimits([{ ...limits()[0], ...bad }]))).status).toBe(400);
  }
  expect((await put(withLimits(limits()))).status).toBe(204);
  const mine = ((await get(s, owner, "/v1/me/workers")).items ?? []).find(
    (w) => w.id === id,
  ) as Json;
  const stored = (mine.report as Json).limits as Json[];
  expect(stored.map((l) => ({ ...l, paused: undefined }))).toEqual(
    limits().map((l) => ({ ...l, paused: undefined })),
  );
  const line = async (who: string) =>
    ((await get(s, who, "/v1/projects/alpha/team")).machines as Json[])[0] as Json;
  const own = await line(owner);
  expect(own.name).toBe("mac-51");
  const seen = await line(mem);
  expect(seen.name).toBeNull();
  const l0 = (seen.limits as Json[])[0] as Json;
  expect([l0.left, l0.resets_at]).toEqual([0.3, 1_796_000_000]);
  // Only the recipes this project's team uses.
  expect(l0.recipes).toEqual([{ role: "build", recipe: "build" }]);
  // Who does not see the Team gets nothing.
  const out = await call(s, "GET", "/v1/projects/alpha/team", outsider);
  expect(out.ok).toBe(false);
  expect(await out.text()).not.toContain("limits");
});

test("a machine without projects tells its owner only", async () => {
  const s = testServer();
  const [owner, ownerId] = login(s, "owner");
  const [, otherId] = login(s, "other");
  const [id, token] = await teamMachine(s, owner, 52);
  const mine = await open(s, ownerId);
  const theirs = await open(s, otherId);
  await mine.drain(300);
  await theirs.drain(300);
  const put = () => call(s, "PUT", "/v1/worker/report", token, withLimits(limits()));
  expect((await put()).status).toBe(204);
  const told = await mine.frame(5000);
  expect([told?.[0], told?.[1].machines]).toEqual(["work", [id]]);
  expect(await theirs.frame(500)).toBeNull();
  await mine.drain(300);
  // The same report again tells nothing.
  expect((await put()).status).toBe(204);
  expect(await mine.frame(500)).toBeNull();
});

function template(name: string, checks: string[][]) {
  const digest = createHash("sha256")
    .update(canonicalJson({ checks, timeout_s: 600 }))
    .digest("hex");
  return { name, checks, timeout_s: 600, digest };
}

test("a team changes its check template only with the explicit switch", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const pid = await project(s, owner, "alpha");
  const [id, token] = await teamMachine(s, owner, 51);
  const first = await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const templates = [
    template("rust", [["mitts", "test"]]),
    template("changed", [["/opt/check.sh"]]),
  ];
  const report = { recipes: recipes(), templates, slot: 1, active: null };
  expect((await call(s, "PUT", "/v1/worker/report", token, report)).status).toBe(204);
  const next: Json = { ...setup(id), template: "changed" };
  const refused = await call(s, "PUT", TEAM, owner, next);
  expect(refused.ok).toBe(false);
  expect(await refused.text()).toContain("--rebind-template");
  const profileOf = async () =>
    (((await get(s, token, "/v1/worker/grants")).items ?? [])[0]?.profile as Json).name;
  expect(await profileOf()).toBe("rust");
  next.rebind_template = true;
  const moved = await ok(call(s, "PUT", TEAM, owner, next));
  expect([(moved.profile as Json).name, (moved.profile as Json).checks]).toEqual([
    "changed",
    [["/opt/check.sh"]],
  ]);
  expect(moved.roles).toEqual(first.roles);
  expect(await profileOf()).toBe("changed");
  expect(await ok(call(s, "PUT", TEAM, owner, next))).toEqual(moved);
  // The Queue keeps the earlier template for planned work and may take new work.
  const db = getProjectDb(s.state.projects, pid);
  const queueDevice = String(((first.roles as Json[])[3] as Json).device_id);
  const queue = () =>
    read(db, (c) => {
      const row = c
        .query("SELECT allowed FROM work_queue_devices WHERE device_id=?1")
        .get(queueDevice) as { allowed: string };
      return (JSON.parse(row.allowed) as Json[]).map((p) => p.profile);
    });
  expect(queue()).toEqual(["rust", "changed"]);
  // Moving back adds no second entry for a template the Queue already has.
  const back = await ok(call(s, "PUT", TEAM, owner, { ...setup(id), rebind_template: true }));
  expect(back.profile).toEqual(first.profile);
  expect(queue()).toEqual(["rust", "changed"]);
});

test("a changed worker report is told to the projects it serves", async () => {
  const s = testServer();
  const [owner, ownerId] = login(s, "owner");
  const a = await project(s, owner, "alpha");
  await project(s, owner, "beta");
  const [id, token] = await teamMachine(s, owner, 33);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const st = await open(s, ownerId);
  await st.drain(300);
  // The report the machine sent, now with two Runs at work.
  const report = {
    recipes: recipes(),
    slot: 1,
    running: 2,
    active: null,
    templates: [template("rust", [["mitts", "test"]])],
  };
  const put = () => call(s, "PUT", "/v1/worker/report", token, report);
  expect((await put()).status).toBe(204);
  const told = await st.frame(5000);
  // Only alpha: beta has no team on this machine. No object, so no notice.
  expect([told?.[0], told?.[1].projects, told?.[1].objects]).toEqual(["work", [a], []]);
  await st.drain(300);
  // The same report again changes nothing and tells nothing.
  expect((await put()).status).toBe(204);
  expect(await st.frame(300)).toBeNull();
});
