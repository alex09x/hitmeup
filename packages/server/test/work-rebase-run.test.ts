/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue conflict with a base that moved on opens a short rebase Run: a fix Run on the saved
// candidate that uses no fix round. When it fails, or its result conflicts again, the Ticket
// goes to a counted fix round as before.

import { expect, test } from "bun:test";
import { get, go, post, send } from "./board.ts";
import { queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup } from "./review.ts";
import { claim, end } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const BASE_CONFLICT = "The candidate conflicts with the current base.";
const conflicts = [{ base: "a".repeat(40), paths: ["NOTES.md", "src/a.ts"], diff: null }];
const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

/** site#1 built green and accepted; the Queue's claimed entry. */
async function accepted(t: Team): Promise<[unknown, string, string, Json]> {
  const [list, builder] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 5);
  return [list, builder, lander, (await ok(take(t, lander, "one"))).entry as Json];
}

const refuse = (t: Team, lander: string, q: Json) =>
  step(t, lander, q, "red", { action: "red", why: BASE_CONFLICT, conflicts });

test("a Queue conflict opens a rebase Run and leaves the fix round alone", async () => {
  const t = await team();
  const [list, builder, lander, q] = await accepted(t);
  await ok(refuse(t, lander, q));
  const tk = await ticket1(t);
  expect([tk.state, tk.waits, tk.fix_round, tk.purpose]).toEqual(["ready", null, 0, "fix"]);
  const note = String(tk.note);
  expect(note).toContain("The base moved and the candidate conflicts with it.");
  expect(note).toContain("Conflicted paths: NOTES.md, src/a.ts.");
  expect(note).toContain("A rebase Run was started");
  const h = await ok(claim(t, builder, "rebase", list));
  expect([(h.run as Json).purpose, (h.run as Json).rebase]).toEqual(["fix", true]);
});

test("a rebase Run that fails is followed by a counted fix round", async () => {
  const t = await team();
  const [list, builder, lander, q] = await accepted(t);
  await ok(refuse(t, lander, q));
  const h = await ok(claim(t, builder, "rebase", list));
  const ended = await ok(
    post(t, builder, finish(h), {
      fence: (h.run as Json).fence,
      key: "rebase-end",
      failed: "the agent's program ended with 2",
    }),
  );
  expect(ended.ticket_state).toBe("ready");
  const tk = await ticket1(t);
  expect([tk.state, tk.fix_round, tk.purpose]).toEqual(["ready", 1, "fix"]);
  expect(String(tk.note)).toContain("did not resolve the conflict with the base");
  expect(String(tk.note)).toContain("Conflicted paths: NOTES.md, src/a.ts.");
  const next = await ok(claim(t, builder, "fix", list));
  expect((next.run as Json).purpose).toBe("fix");
  expect((next.run as Json).rebase).toBeUndefined();
});

test("a rebase result the Queue refuses for a conflict again is a counted fix round", async () => {
  const t = await team();
  const [list, builder, lander, q] = await accepted(t);
  await ok(refuse(t, lander, q));
  const h = await ok(claim(t, builder, "rebase", list));
  await ok(end(t, builder, h.run as Json, "rebase-end", 0));
  const done = await ticket1(t);
  expect(done.state).toBe("review");
  expect(String(done.note)).toContain("Conflicted paths: NOTES.md, src/a.ts.");
  expect(String(done.note)).toContain("resolved the conflict with the base");
  await ok(go(t, t.alex, 1, "accepted"));
  const again = (await ok(take(t, lander, "two"))).entry as Json;
  await ok(refuse(t, lander, again));
  const tk = await ticket1(t);
  expect([tk.state, tk.fix_round, tk.purpose]).toEqual(["ready", 1, "fix"]);
  expect(String(tk.note)).toContain("The rebase Run did not resolve it.");
  const next = await ok(claim(t, builder, "fix", list));
  expect((next.run as Json).rebase).toBeUndefined();
});

test("a failed rebase Run at the fix round limit goes to a person", async () => {
  const t = await team();
  await ok(send(t, "PUT", t.alex, "/fix-rounds", { max_fix_rounds: 1 }));
  const [list, builder] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "fix", list));
  await ok(end(t, builder, fix.run as Json, "fix-end", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  await ok(refuse(t, lander, q));
  const h = await ok(claim(t, builder, "rebase", list));
  expect((h.run as Json).rebase).toBe(true);
  await ok(
    post(t, builder, finish(h), { fence: (h.run as Json).fence, key: "re", failed: "no result" }),
  );
  const tk = await ticket1(t);
  expect([tk.state, tk.waits, tk.fix_round]).toEqual(["review", "person", 1]);
  expect(String(tk.note)).toContain("did not resolve the conflict with the base");
  expect(String(tk.note)).toContain("limit was reached");
});
