/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person moves a Ready Ticket back to Review: the view's `to_review` action
// shows exactly when the move is allowed, and the move works through the API.

import { expect, test } from "bun:test";
import { get, go, send } from "./board.ts";
import { build, reviewSetup } from "./review.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const path = "/requests/site/tickets/1";
const actions = async (t: Awaited<ReturnType<typeof team>>) =>
  ((await get(t, t.alex, path)).actions as Json).to_review;

test("to_review shows for a Ready Ticket with a green candidate, and the move works", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  // Ready with no candidate yet.
  expect(await actions(t)).toBe(false);
  const b = await build(t, builder, list, "build", "end");
  // In Review: the move is not from Ready.
  expect(await actions(t)).toBe(false);
  const returned = await ok(go(t, t.alex, 1, "ready"));
  expect([returned.state, returned.candidate, returned.fix_round]).toEqual(["ready", null, 1]);
  expect(await actions(t)).toBe(true);
  const moved = await ok(go(t, t.alex, 1, "review"));
  expect([moved.state, moved.fix_round]).toEqual(["review", 1]);
  expect(JSON.stringify(moved.candidate)).toContain(String((b.run as Json).id));
  expect(await actions(t)).toBe(false);
});

test("to_review is false when the candidate no longer fits, and the move is refused", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const returned = await ok(go(t, t.alex, 1, "ready"));
  await ok(
    send(t, "PATCH", t.alex, path, { if_rev: returned.rev, criteria: ["Something else is true"] }),
  );
  expect(await actions(t)).toBe(false);
  await expectError(await go(t, t.alex, 1, "review"), 422, "work.move_refused");
  expect((await get(t, t.alex, path)).state).toBe("ready");
});
