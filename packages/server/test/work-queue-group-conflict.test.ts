/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The base does not merge into a group's branch (no Rust counterpart): the
// Queue's red names the conflicting paths, the group's Ticket waits for the
// lead, and one Request to fix the group branch is opened; the same conflict
// again opens no second one; a clean sync lets the Ticket into the Queue again.

import { expect, test } from "bun:test";
import { get, go, post } from "./board.ts";
import { queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { coordinator } from "./shape.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const BRANCH = "hmu/group/g1";

/** The Queue device and an entry of group g1's accepted Ticket, taken by it. */
async function inQueue(t: Team) {
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const h = await ok(claim(t, builder, "build", list));
  await ok(end(t, builder, h.run as Json, "end", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  return lander;
}

const red = (paths: string[]): Json => ({
  action: "red",
  manual: true,
  why: "The base does not merge into the group branch.",
  group_conflict: { branch: BRANCH, paths },
});

const fixes = async (t: Team) =>
  ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) =>
    String(r.title).startsWith("Fix group branch g1"),
  );

test("a group-branch conflict makes the Ticket wait for the lead and opens one Request; a clean sync frees it", async () => {
  const t = await team();
  const lander = await inQueue(t);
  const lead = await coordinator(t, "planner", 7);
  const q = (await ok(take(t, lander, "take-1"))).entry as Json;
  expect(q.group_branch).toBe(BRANCH);
  const r = await ok(step(t, lander, q, "red-1", red(["a.txt", "b.txt"])));
  expect(r.phase).toBe("retired");
  // The lead (the Coordinator) is woken by the line of the fix Request.
  const woken = await t.inbox(lead, "?attention=wake");
  expect(woken.map((i) => String((i.message as Json).body))).toEqual([
    expect.stringContaining("Fix group branch g1"),
  ]);
  const ticket = await get(t, t.alex, "/requests/site/tickets/1");
  expect(ticket.waits).toBe("lead");
  expect(String(ticket.note)).toContain("Waits for the lead");
  const first = await fixes(t);
  expect(first).toHaveLength(1);
  expect(first[0]?.title).toBe("Fix group branch g1: a.txt, b.txt");
  expect(first[0]?.state).toBe("inbox");
  // While it waits the Queue does not take it again.
  expect((await ok(take(t, lander, "take-2"))).entry).toBeNull();
  // The branch is still behind: nothing changes.
  await ok(post(t, lander, "/queue/branches/g1/behind", { repo: "web", behind: 2, base: "main" }));
  expect((await ok(take(t, lander, "take-3"))).entry).toBeNull();
  // A clean sync is reported: the Ticket is eligible again, nobody re-queues it.
  await ok(post(t, lander, "/queue/branches/g1/behind", { repo: "web", behind: 0, base: "main" }));
  expect((await get(t, t.alex, "/requests/site/tickets/1")).waits).toBeFalsy();
  const again = (await ok(take(t, lander, "take-4"))).entry as Json;
  expect(again).not.toBeNull();
  expect(again.group_branch).toBe(BRANCH);
  // The same group reported again, even with other paths, opens no second open Request.
  await ok(step(t, lander, again, "red-2", red(["b.txt", "c.txt"])));
  expect(await fixes(t)).toHaveLength(1);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).waits).toBe("lead");
});
