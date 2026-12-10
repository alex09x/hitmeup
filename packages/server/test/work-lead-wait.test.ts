/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket whose Runs failed MAX_FAILED times in a row waits for the lead:
// the Ticket JSON says `waits: "lead"` with a note, the board names it, and a
// person may still start it again, edit it and cancel it.

import { expect, test } from "bun:test";
import { get, go, post, send } from "./board.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

/** site#1 after three Runs with no green result; the Runner's token and its allowed list. */
async function stuck(): Promise<[Team, string, unknown]> {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok] = await runner(t, "builder", 1);
  for (const n of [1, 2, 3]) {
    const run = (await ok(claim(t, tok, `k${n}`, list))).run as Json;
    await ok(end(t, tok, run, `e${n}`, 1));
  }
  return [t, tok, list];
}

test("the Ticket JSON and the board show that it waits for the lead", async () => {
  const [t] = await stuck();
  const tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["ready", "lead"]);
  expect(String(tk.note)).toContain("waits for the lead");
  expect(String(tk.next_step)).toContain("waits for the lead");
  // A person may act on it as on one that waits for a person.
  const actions = tk.actions as Json;
  expect([actions.resume, actions.cancel, actions.supersede]).toEqual([true, true, true]);
  const waiting = JSON.stringify(await get(t, t.alex, "/waiting"));
  expect(waiting).toContain("site#1");
  expect(waiting).toContain("it waits for the lead");
});

test("a person edits and then starts again a Ticket that waits for the lead", async () => {
  const [t, tok, list] = await stuck();
  let tk = await ticket1(t);
  await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/1", { title: "Again", if_rev: tk.rev }),
  );
  tk = await ticket1(t);
  expect([tk.state, tk.waits, tk.title]).toEqual(["ready", "lead", "Again"]);
  expect((await ok(claim(t, tok, "k4", list))).run).toBeNull();
  await ok(go(t, t.alex, 1, "ready"));
  expect((await ticket1(t)).waits).toBeNull();
  expect(((await ok(claim(t, tok, "k5", list))).run as Json).fence).toBe(4);
});

test("a person cancels a Ticket that waits for the lead", async () => {
  const [t] = await stuck();
  const tk = await ticket1(t);
  await ok(post(t, t.alex, "/requests/site/tickets/1/move", { to: "cancelled", if_rev: tk.rev }));
  expect((await ticket1(t)).state).toBe("cancelled");
});
