/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An accepted candidate the Queue rebuilt on a moved base with an unchanged patch comes back as
// an intent (the Runner's checks run again on the new commit): the Ticket stays in the accepted
// flow, no review Run is made, and the new head lands.

import { expect, test } from "bun:test";
import { get } from "./board.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const ticket1 = (t: Awaited<ReturnType<typeof team>>) => get(t, t.alex, "/requests/site/tickets/1");

test("an intent on a rebuilt head keeps the Ticket accepted, makes no review and lands the new head", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = ((await ok(take(t, a, "take"))).entry ?? {}) as Json;
  const before = (await ticket1(t)).runs as Json[];
  // The Queue rebuilt the candidate on a newer base: its checks ran again there and passed.
  const landing = await ok(step(t, a, q, "intent", intent("c", "d", 0)));
  expect(landing.phase).toBe("landing");
  const held = await ticket1(t);
  expect(held.state).toBe("queue");
  expect(held.runs as Json[]).toHaveLength(before.length);
  expect(((held.runs as Json[])[0] as Json).head_sha).not.toBe("d".repeat(40));
  expect((await ok(step(t, a, q, "seen", observed("d", true)))).state).toBe("done");
  expect((await ticket1(t)).state).toBe("done");
});

test("an intent whose rebuilt checks are red is refused and the Ticket stays accepted", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = ((await ok(take(t, a, "take"))).entry ?? {}) as Json;
  await expectError(await step(t, a, q, "red-intent", intent("c", "d", 1)), 400, "request.invalid");
  const held = await ticket1(t);
  expect(held.state).toBe("queue");
  expect((held.runs as Json[]).length).toBe(1);
});
