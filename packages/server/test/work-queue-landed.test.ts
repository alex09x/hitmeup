/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person's Accept of a conflict resolution lands it; a candidate the base
// already holds is Done and lets its dependents go.

import { expect, test } from "bun:test";
import { get, go, post, thread, ticket } from "./board.ts";
import { observed, queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { allowed, claim, endBody, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");
const evidence = (diff: string | null) => [{ base: "a".repeat(40), paths: ["NOTES.md"], diff }];

/** site#1 built, sent back, fixed with a conflict resolution, and accepted by alex: the Queue holds it. */
async function acceptedResolution(t: Team, diff: string | null): Promise<void> {
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "fix", list));
  const body = endBody(fix.run as Json, "fix-end", 0);
  (body.result as Json).conflicts = evidence(diff);
  const ended = await ok(post(t, builder, finish(fix), body));
  if (diff !== null) {
    // The reviewer cannot check the resolution either: it waits for a person.
    const h = await ok(claim(t, rev, "review", list));
    const v = verdict(h, "try", "met");
    ((v.review as Json).verdict as Json).findings = [];
    ((v.review as Json).verdict as Json).criteria = [
      { id: "c1", outcome: "met" },
      { id: "preserve_base", outcome: "cannot_check" },
    ];
    await ok(post(t, rev, finish(h), v));
  } else {
    // The lead comes before a person; alex's acceptance below is the person step.
    expect([ended.ticket_state, ended.waits]).toEqual(["review", "lead"]);
  }
  expect((await ticket1(t)).state).toBe("review");
  expect((await ok(go(t, t.alex, 1, "accepted"))).state).toBe("accepted");
}

for (const [name, diff] of [
  ["its evidence is complete", "-hitmeup"],
  ["its conflict evidence is unavailable", null],
] as const) {
  test(`an accepted conflict resolution lands and never returns to Review when ${name}`, async () => {
    const t = await team();
    await acceptedResolution(t, diff);
    const lander = await queueDevice(t, "lander", 5);
    const q = (await ok(take(t, lander, "one"))).entry as Json;
    expect((q.source as Json).person_accepted).toBe(true);
    // On a moved base the diff changed: for an accepted resolution that is an intent, not a recheck.
    const body = {
      action: "recheck",
      old: "c".repeat(40),
      head: "d".repeat(40),
      checks: [{ argv: ["true"], exit: 0, secs: 1 }],
      conflicts: evidence(diff),
    };
    const v = await ok(step(t, lander, q, "recheck", body));
    expect([v.state, v.phase]).toEqual(["queue", "landing"]);
    expect((await ticket1(t)).state).toBe("queue");
    expect((await ok(step(t, lander, q, "seen", observed("d", true)))).state).toBe("done");
    const done = await ticket1(t);
    expect(done.state).toBe("done");
    const words = await thread(t, t.alex, done.thread_id);
    expect(words.some((l) => l.includes("Review candidate"))).toBe(false);
  });
}

test("a candidate the base holds is Done without an intent and releases a dependent", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  await ticket(t, {
    title: "Link it",
    criteria: ["it opens"],
    profile: "web",
    blocked_by: ["site#1"],
  });
  await expectError(await go(t, t.alex, 2, "ready"), 409, "work.blocked");
  const [b] = await runner(t, "builder", 1);
  const h = await ok(claim(t, b, "build", list));
  const end = endBody(h.run as Json, "end", 0);
  await ok(post(t, b, `/runs/${String((h.run as Json).id)}/end`, end));
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect(q.phase).toBe("checking");
  const contained = { action: "contained", base: "a".repeat(40) };
  expect((await ok(step(t, lander, q, "contained", contained))).state).toBe("done");
  const done = await ticket1(t);
  expect([done.state, done.queue ?? null]).toEqual(["done", null]);
  // The blocker is Done: the dependent is Ready at once.
  expect((await get(t, t.alex, "/requests/site/tickets/2")).state).toBe("ready");
});
