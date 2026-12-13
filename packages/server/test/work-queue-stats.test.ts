/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET …/queue/stats?hours=N&repo=R` (no Rust counterpart): `hours` is 1 to
// 720 and 24 by default, the repository is optional, and only a Queue device
// reads it, as the other Queue read routes.

import { expect, test } from "bun:test";
import { LANE_HOUR_MS, reportToWire } from "@hitmeup/proto";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import { subscribe } from "../src/hub.ts";
import { queueDevice } from "./queue.ts";
import { ready, runner } from "./runs.ts";
import { call, ok, type Team, team } from "./team.ts";
import { setup, teamMachine } from "./worker.ts";

const stats = (t: Team, who: string, query: string) =>
  call(t.srv, "GET", `/v1/projects/${t.name}/queue/stats${query}`, who);

test("c2: hours default to 24 and are 1 to 720; the repository is optional", async () => {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  const day = await ok(stats(t, lander, ""));
  expect(day).toMatchObject({ hours: 24, landed: 0, per_hour: 0, mean_batch: 0, batches: 0 });
  expect((day.by_hour as unknown[]).length).toBe(24);
  expect((await ok(stats(t, lander, "?hours=1&repo=web"))).by_hour as unknown[]).toHaveLength(1);
  expect(((await ok(stats(t, lander, "?hours=720"))).by_hour as unknown[]).length).toBe(720);
  for (const bad of ["?hours=0", "?hours=721", "?hours=-3", "?hours=x", "?hours=1.5", "?hours="])
    expect((await stats(t, lander, bad)).status).toBe(400);
  expect((await stats(t, lander, "?repo=")).status).toBe(400);
});

test("c2: only a Queue device of the repository may read it", async () => {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  // An agent that is not a Queue device, or not of that repository, is refused.
  expect((await stats(t, builder, "")).status).toBe(403);
  expect((await stats(t, builder, "?repo=web")).status).toBe(403);
  expect((await stats(t, lander, "?repo=other")).status).toBe(403);
  expect((await stats(t, lander, "?repo=web")).status).toBe(200);
  expect((await call(t.srv, "DELETE", "/v1/agent-auth/session", lander)).status).toBe(204);
  expect((await stats(t, lander, "?repo=web")).status).toBe(401);
});

test("board and queue stats share the rolling hour across simultaneous lanes", async () => {
  const t = await team();
  const [id, token] = await teamMachine(t.srv, t.alex, 72);
  const binding = setup(id);
  await ok(
    call(t.srv, "PUT", `/v1/projects/${t.name}/worker-team`, t.alex, {
      ...binding,
      repo: { ...(binding.repo as object), name: "web" },
    }),
  );
  const lander = await queueDevice(t, "lander", 3);
  const report = worker(t.srv.db, id)?.report;
  if (report == null) throw new Error("missing worker report");
  const now = t.srv.clock.nowMs();
  const lane = { project_id: t.pid, repo: "web", role: "build", lane: 0 };
  const a = { ...lane, idle: [now - LANE_HOUR_MS, now], taken: [now], why: "waiting for CI" };
  const b = { ...lane, lane: 1, idle: [now, now + 1], taken: [now - 1] };
  const put = async (activity: unknown[]) => {
    const response = await call(t.srv, "PUT", "/v1/worker/report", token, {
      ...(reportToWire(report) as object),
      lane_activity: activity,
    });
    expect(response.status).toBe(204);
  };
  const board = async () => (await ok(t.get(t.alex, `/v1/projects/${t.name}/board`))).lane_activity;
  await put([a, b]);
  const activity = await board();
  expect(activity).toMatchObject({
    idle_passes: 2,
    runs_taken: 2,
    lanes: [
      { lane: 0, idle_passes: 1, runs_taken: 1, why: "waiting for CI" },
      { lane: 1, idle_passes: 1, runs_taken: 1 },
    ],
  });
  expect((await ok(stats(t, lander, "?hours=24&repo=web"))).lane_activity).toEqual(activity);
  const events: string[] = [];
  const off = subscribe(t.srv.state.hub, (project) => events.push(project));
  try {
    await put([{ ...a, idle: [now, now] }, b]);
    expect(events).toEqual([]);
    await put([{ ...a, why: undefined }, b]);
    expect(events.filter((p) => p === t.pid)).toHaveLength(1);
    await put([a, b]);
    expect(events.filter((p) => p === t.pid)).toHaveLength(2);
  } finally {
    off();
  }
  t.srv.clock.advance(LANE_HOUR_MS + 1);
  expect(await board()).toEqual({ idle_passes: 0, runs_taken: 0, lanes: [] });
});
