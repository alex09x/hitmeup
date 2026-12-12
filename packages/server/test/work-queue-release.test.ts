/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The `release` step of the step route (a batch member whose chain was cut before its intent):
// the zod schema accepts it, a checking entry goes back to waiting with its Ticket still queued,
// a repeat of the key gives the same answer, and a stale fence or an entry in landing refuses it.

import { expect, test } from "bun:test";
import { get } from "./board.ts";
import { accepted, intent, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const release: Json = { action: "release" };

test("release sends a checking entry back to waiting and refuses a landing one", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const lander = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect(q).not.toBeNull();
  await expectError(
    await step(t, lander, { ...q, fence: Number(q.fence) + 1 }, "stale", release),
    410,
    "work.run_gone",
  );
  const v = await ok(step(t, lander, q, "release", release));
  expect([v.state, v.phase, v.refusals]).toEqual(["queue", "waiting", 0]);
  expect(await ok(step(t, lander, q, "release", release))).toEqual(v);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("queue");
  // The entry waits for the lease no more: a later claim takes it again, in a new fence.
  const again = (await ok(take(t, lander, "two"))).entry as Json;
  expect(again.id).toBe(q.id);
  expect(Number(again.fence)).toBeGreaterThan(Number(q.fence));
  const landing = await ok(step(t, lander, again, "intent", intent("a", "b", 0)));
  expect(landing.phase).toBe("landing");
  await expectError(await step(t, lander, again, "late", release), 410, "work.run_gone");
});
