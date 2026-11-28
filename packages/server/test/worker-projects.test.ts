/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's team in projects (hitmeup-server tests/worker_projects.rs).

import { expect, test } from "bun:test";
import { workerDeviceOwner } from "@hitmeup/store/src/project/worker-team.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { notify } from "../src/hub.ts";
import { getProjectDb } from "../src/projects.ts";
import { getAuth, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const get = async (s: ReturnType<typeof testServer>, token: string, path: string) =>
  ok(getAuth(s, path, token));
const PATH = "/v1/projects/alpha/worker-team";

test("two projects: the directory, replays and owner-bound authority", async () => {
  const s = testServer();
  const [owner, ownerId] = login(s, "owner");
  const [other, otherId] = login(s, "other");
  const [member, memberId] = login(s, "member");
  const a = await project(s, owner, "alpha");
  const b = await project(s, owner, "beta");
  const admin = accountById(s.db, otherId);
  const reader = accountById(s.db, memberId);
  if (admin === null || reader === null) throw new Error("accounts");
  s.addProjectMember(a, admin, "admin");
  s.addProjectMember(a, reader, "member");
  const [id, token] = await teamMachine(s, owner, 11);
  const [foreign, foreignToken] = await teamMachine(s, other, 12);
  expect((await get(s, owner, PATH)).mode).toBe("manual");
  for (const [human, w] of [
    [other, id],
    [owner, foreign],
    [member, id],
  ] as const) {
    expect((await call(s, "PUT", PATH, human, setup(w))).status).toBe(403);
  }
  expect((await getAuth(s, "/v1/worker/grants", owner)).status).toBe(401);
  expect((await call(s, "PUT", PATH, token, setup(id))).status).toBe(401);
  for (const p of ["alpha", "beta"]) {
    const path = `/v1/projects/${p}/worker-team`;
    const first = await ok(call(s, "PUT", path, owner, setup(id)));
    expect(await ok(call(s, "PUT", path, owner, setup(id)))).toEqual(first);
    expect(first.group).toBe("dev");
    const roles = first.roles as Json[];
    expect(roles.map((r) => r.role)).toEqual(["shape", "build", "review", "queue", "chat"]);
    expect((first.profile as Json).rev).toBe(1);
    const db = getProjectDb(s.state.projects, p === "alpha" ? a : b);
    for (const role of roles) {
      const authority = workerDeviceOwner(db, String(role.device_id));
      expect(authority?.worker_id).toBe(id);
      expect(authority?.owner_account_id).toBe(ownerId);
      expect(authority?.current_grant).not.toBeNull();
    }
  }
  const managed = ((await get(s, owner, "/v1/projects/alpha/team")).seats as Json[]).filter(
    (r) => r.worker_managed === true,
  );
  expect(managed.length).toBe(5);
  for (const seat of managed) {
    expect((seat.provider as Json).tool).toBe("codex");
    expect(seat.state).toBe("Worker connected");
  }
  const directory = (await get(s, token, "/v1/worker/grants")).items as Json[];
  expect(directory.length).toBe(2);
  const firstRole = (i: number) => ((directory[i] as Json).roles as Json[])[0] as Json;
  expect(firstRole(0).device_id).not.toBe(firstRole(1).device_id);
  expect((await get(s, foreignToken, "/v1/worker/grants")).items).toEqual([]);
  for (const t of [other, member]) {
    const pub = await get(s, t, PATH);
    expect(pub.mode).toBe("team");
    const text = JSON.stringify(pub);
    expect(text).not.toContain("device_id");
    expect(pub.worker_id).toBeNull();
    expect((pub.profile as Json).checks).toBeUndefined();
    expect((pub.repo as Json).url).toBeUndefined();
    expect(text).not.toContain("public_key");
  }
  // Losing owner/admin rights immediately removes directory eligibility.
  await ok(call(s, "PATCH", "/v1/projects/alpha/members/other", owner, { role: "owner" }));
  await ok(call(s, "PATCH", "/v1/projects/alpha/members/owner", other, { role: "member" }));
  expect(((await get(s, token, "/v1/worker/grants")).items as Json[]).length).toBe(1);
});

test("explicit adoption and the profile revision are preserved", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  await project(s, owner, "alpha");
  const [id, token] = await teamMachine(s, owner, 21);
  const agent = await ok(call(s, "POST", "/v1/projects/alpha/agents", owner, { name: "build" }));
  expect((await call(s, "PUT", PATH, owner, setup(id))).ok).toBe(false);
  expect((await get(s, token, "/v1/worker/grants")).items).toEqual([]);
  const req: Json = { ...setup(id), adopt: { build: "build" } };
  const first = await ok(call(s, "PUT", PATH, owner, req));
  const build = (x: Json) => (x.roles as Json[])[1] as Json;
  expect(build(first).agent_id).toBe(agent.id);
  // A new unrelated latest revision must not change a replay's pinned grant.
  const newer = { repo: "main", checks: [["other-check"]], timeout_s: 600 };
  await ok(call(s, "PUT", "/v1/projects/alpha/profiles/rust", owner, newer));
  expect(await ok(call(s, "PUT", PATH, owner, req))).toEqual(first);
  const replacement = await ok(
    call(s, "POST", "/v1/projects/alpha/agents", owner, { name: "replacement" }),
  );
  req.adopt = { build: replacement.id };
  expect((await call(s, "PUT", PATH, owner, req)).ok).toBe(false);
  req.overrides = { build: "build" };
  const changed = await ok(call(s, "PUT", PATH, owner, req));
  expect(build(changed).agent_id).toBe(replacement.id);
  expect(build(changed).device_id).not.toBe(build(first).device_id);
});

/** A reader whose read left pending by a timeout is the next read. */
function chunks(r: ReadableStreamDefaultReader<Uint8Array>) {
  let pending: ReturnType<typeof r.read> | null = null;
  return async (ms: number): Promise<string | null> => {
    pending ??= r.read();
    const t = new Promise<"timeout">((done) => setTimeout(() => done("timeout"), ms));
    const got = await Promise.race([pending, t]);
    if (got === "timeout") return "timeout";
    pending = null;
    return got.done ? null : new TextDecoder().decode(got.value);
  };
}

test("a wake is project scoped and rechecks sessions", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const a = await project(s, owner, "alpha");
  const b = await project(s, owner, "beta");
  const [id, token] = await teamMachine(s, owner, 31);
  await ok(call(s, "PUT", PATH, owner, setup(id)));
  const feed = await getAuth(s, "/v1/worker/events", token);
  expect(feed.status).toBe(200);
  expect(feed.headers.get("content-type")?.startsWith("text/event-stream")).toBe(true);
  const next = chunks((feed.body as ReadableStream<Uint8Array>).getReader());
  expect(await next(4000)).toContain("ready");
  notify(s.state.hub, b);
  expect(await next(300)).toBe("timeout");
  // A new grant becomes eligible without reconnecting the one machine feed.
  await ok(call(s, "PUT", "/v1/projects/beta/worker-team", owner, setup(id)));
  const event = String(await next(4000));
  expect(event).toContain("wake");
  expect(event).toContain(b);
  expect(event).not.toContain(a);
  for (const word of ["token", "device_id", "checks"]) expect(event).not.toContain(word);
  expect((await call(s, "DELETE", `/v1/me/workers/${id}`, owner)).status).toBe(204);
  expect(await next(4000)).toBeNull();
  expect((await getAuth(s, "/v1/worker/grants", token)).status).toBe(401);
});
