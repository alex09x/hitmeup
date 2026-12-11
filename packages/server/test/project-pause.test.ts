/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, spyOn, test } from "bun:test";
import { closeProject, openProject, setClock } from "@hitmeup/store/src/project/index.ts";
import { PROJECT_PAUSED_WHY, setProjectPause } from "@hitmeup/store/src/project/pause.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post, site } from "./board.ts";
import { intent, observed, queueDevice, step, take } from "./queue.ts";
import { finish as reviewPath, reviewSetup, verdict } from "./review.ts";
import { allowed, claim, end, webProfile } from "./runs.ts";
import { ask, coordinator, draft, finish } from "./shape.ts";
import { expectError, tempDir, testServer } from "./support.ts";
import { call, type Json, login, ok, type Team, team } from "./team.ts";

const pause = (t: Team) => ok(post(t, t.alex, "/pause", {}));
const resume = (t: Team) => ok(post(t, t.alex, "/resume", {}));

test("only project managers can pause or resume, and the authenticated pause survives restart", async () => {
  const dir = tempDir();
  const srv = testServer(dir);
  const [ira] = login(srv, "ira");
  const project = await ok(call(srv, "POST", "/v1/projects", ira, { name: "fern" }));
  const path = "/v1/projects/fern";
  const mina = srv.createAccount("mina");
  const admin = srv.cliToken(mina.id);
  const adminId = srv.addProjectMember(String(project.id), mina, "admin");
  const nell = srv.createAccount("nell");
  const member = srv.cliToken(nell.id);
  srv.addProjectMember(String(project.id), nell, "member");
  for (const action of ["pause", "resume"]) {
    await expectError(await call(srv, "POST", `${path}/${action}`, member), 403, "scope.forbidden");
  }
  const at = srv.clock.nowMs();
  const first = { paused_at: at, paused_by: adminId };
  expect(
    await ok(call(srv, "POST", `${path}/pause`, admin, { paused_by: project.principal_id })),
  ).toEqual({
    pause: first,
  });
  srv.clock.advance(1000);
  expect(await ok(call(srv, "POST", `${path}/pause`, ira))).toEqual({ pause: first });
  await expectError(await call(srv, "POST", `${path}/resume`, member), 403, "scope.forbidden");
  srv.stop();

  const restarted = testServer(dir, srv.clock);
  expect((await ok(call(restarted, "GET", `${path}/settings`, ira))).pause).toEqual({
    ...first,
    paused_by_name: "mina",
  });
  expect((await ok(call(restarted, "GET", `${path}/board`, ira))).pause).toMatchObject({
    ...first,
    why: expect.stringContaining("New work waits"),
  });
  expect(await ok(call(restarted, "POST", `${path}/resume`, admin))).toEqual({ pause: null });
  expect(await ok(call(restarted, "POST", `${path}/resume`, ira))).toEqual({ pause: null });
  restarted.stop();
});

test("pausing one project holds its new shaping work while another project still schedules", async () => {
  const t = await team();
  const other = await team(t.srv, "meadow");
  await site(t);
  await site(other);
  const list = allowed(await webProfile(t));
  const otherList = allowed(await webProfile(other));
  const planner = await coordinator(t, "linden", 1);
  const otherPlanner = await coordinator(other, "hazel", 2);
  const request = await get(t, t.alex, "/requests/site");

  await pause(t);
  await expectError(await post(t, planner, "/pause", {}), 403, "scope.forbidden");
  await expectError(await post(t, planner, "/resume", {}), 403, "scope.forbidden");
  expect((await ok(ask(t, planner, "shape", list))).run).toBeNull();
  expect(await get(t, t.alex, "/requests/site")).toEqual(request);
  expect((await ok(ask(other, otherPlanner, "shape", otherList))).run).toBeTruthy();

  await resume(t);
  const run = await ok(ask(t, planner, "shape", list));
  expect(run.run).toBeTruthy();
  await pause(t);
  expect((await ok(ask(t, planner, "shape", list))).run).toEqual(run.run);
  await ok(finish(t, planner, run, "shaped", draft()));
});

test("paused builder, reviewer and Queue claims leave their work in place", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  const lander = await queueDevice(t, "alder", 3);
  const ticket = () => get(t, t.alex, "/requests/site/tickets/1");
  const ready = await ticket();

  await pause(t);
  expect((await ok(claim(t, builder, "build", list))).run).toBeNull();
  await resume(t);
  await resume(t);
  expect(await ticket()).toEqual(ready);

  const run = (await ok(claim(t, builder, "build", list))).run as Json;
  await pause(t);
  expect((await ok(claim(t, builder, "build", list))).run).toEqual(run);
  await ok(end(t, builder, run, "built", 0));
  const waiting = await ticket();
  expect(waiting.state).toBe("review");
  expect((await ok(claim(t, reviewer, "review", list))).run).toBeNull();
  await resume(t);
  expect(await ticket()).toEqual(waiting);

  const review = await ok(claim(t, reviewer, "review", list));
  await pause(t);
  await ok(post(t, reviewer, reviewPath(review), verdict(review, "reviewed", "met")));
  const accepted = await ticket();
  expect(accepted.state).toBe("accepted");
  expect((await ok(take(t, lander, "land"))).entry).toBeNull();
  expect(await ticket()).toEqual(accepted);
  await resume(t);
  await resume(t);
  expect(await ticket()).toEqual(accepted);

  const entry = (await ok(take(t, lander, "land"))).entry as Json;
  expect(entry).toBeTruthy();
  const queued = await ticket();
  await pause(t);
  await resume(t);
  await resume(t);
  expect(await ticket()).toEqual(queued);
  await pause(t);
  expect((await ok(take(t, lander, "land"))).entry).toEqual(entry);
  await ok(step(t, lander, entry, "intent", intent("a", "b", 0)));
  expect((await ok(step(t, lander, entry, "observed", observed("b", true)))).state).toBe("done");
});

test("a pause on another connection wins after the claim's preflight", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const ready = await get(t, t.alex, "/requests/site/tickets/1");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const owner = principalByName(db, "alex");
  if (owner === null) throw new Error("Missing project owner");
  const other = openProject(db.path, t.pid);
  setClock(other, () => t.srv.clock.nowMs());
  // Commit the pause after the route's read of project status, just before the claim takes the write lock.
  const run = db.writer.run.bind(db.writer);
  const boundary = spyOn(db.writer, "run").mockImplementation((sql, ...args) => {
    if (sql === "BEGIN IMMEDIATE") {
      boundary.mockRestore();
      setProjectPause(other, owner.id, true);
    }
    return run(sql, ...args);
  });
  try {
    expect(await ok(claim(t, builder, "racing", list))).toEqual({
      run: null,
      why: `site#1: ${PROJECT_PAUSED_WHY}`,
    });
  } finally {
    boundary.mockRestore();
    closeProject(other);
  }
  expect(await get(t, t.alex, "/requests/site/tickets/1")).toEqual(ready);

  await resume(t);
  expect((await ok(claim(t, builder, "racing", list))).run).toBeTruthy();
});
