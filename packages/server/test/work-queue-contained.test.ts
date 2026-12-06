/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A candidate the base already holds is Done without checks or a Review.

import { expect, test } from "bun:test";
import { get, thread } from "./board.ts";
import { accepted, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const contained = (base: string): Json => ({ action: "contained", base: base.repeat(40) });

test("a candidate already in the base ends Done and settles the Request", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const lander = await queueDevice(t, "lander", 2);
  const other = await queueDevice(t, "standby", 3);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect(q).not.toBeNull();
  await expectError(await step(t, other, q, "stranger", contained("a")), 410, "work.run_gone");
  await expectError(
    await step(t, lander, { ...q, fence: Number(q.fence) + 1 }, "stale", contained("a")),
    410,
    "work.run_gone",
  );
  const v = await ok(step(t, lander, q, "contained", contained("a")));
  expect(v.state).toBe("done");
  expect(v.phase).toBe("done");
  expect(await ok(step(t, lander, q, "contained", contained("a")))).toEqual(v);
  const req = await get(t, t.alex, "/requests/site");
  expect(req.state).toBe("done");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("last open Ticket landed"))).toBe(true);
});
