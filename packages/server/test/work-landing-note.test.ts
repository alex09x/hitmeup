/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reviewer's landing note is stored with the verdict and handed to the
// Queue with the entry; an over-long or attributed one is refused.

import { expect, test } from "bun:test";
import { get, post } from "./board.ts";
import { queueDevice, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

/** site#1 built; its reviewer's verdict carries `note` (or no note field when undefined). */
async function reviewed(t: Team, note: string | undefined, outcome = "met") {
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const h = await ok(claim(t, rev, "review", list));
  const v = verdict(h, "try", outcome);
  if (note !== undefined) ((v.review as Json).verdict as Json).landing_note = note;
  return { h, v, rev };
}

test("a verdict with a landing note is stored and the Queue entry carries it", async () => {
  const t = await team();
  const { h, v, rev } = await reviewed(t, "Rewords the title as asked.\nSecond line.");
  await ok(post(t, rev, finish(h), v));
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("accepted");
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect((q.source as Json).landing_note).toBe("Rewords the title as asked.\nSecond line.");
});

test("a verdict without a landing note hands the Queue none", async () => {
  const t = await team();
  const { h, v, rev } = await reviewed(t, undefined);
  await ok(post(t, rev, finish(h), v));
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect(Object.keys(q.source as Json)).not.toContain("landing_note");
});

for (const [name, note] of [
  ["is too long", "x".repeat(1001)],
  ["has a co-author line", "Fine.\nCo-Authored-By: Someone <a@b.example>"],
  ["has a generated-with line", "Generated with a tool"],
  ["has a Ticket line", "Ticket: other#9"],
  ["has a carriage return", "one\r\ntwo"],
  ["is blank", "  "],
] as const) {
  test(`a verdict whose landing note ${name} is refused`, async () => {
    const t = await team();
    const { h, v, rev } = await reviewed(t, note);
    await expectError(await post(t, rev, finish(h), v), 400, "request.invalid");
    expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("review");
  });
}
