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
import { queueDevice } from "./queue.ts";
import { ready, runner } from "./runs.ts";
import { call, ok, type Team, team } from "./team.ts";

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
});
