/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rounds of new lines (worker-rounds.ts): one line per role per round, in job
// order, while there is room; a one-lane role (queue, chat) joins the same rounds.

import { expect, test } from "bun:test";
import { type Candidate, rounds } from "../src/worker-rounds.ts";

/** A role with `lanes` idle lanes (infinite: many); `places` is the room all roles share. */
function world(places: number) {
  const started: string[] = [];
  const room = () => started.length < places;
  const role = (name: string, lanes: number): Candidate => {
    let used = 0;
    return {
      next: () => (used < lanes ? used : undefined),
      start: (k) => {
        used = k + 1;
        started.push(name);
      },
    };
  };
  return { started, room, role };
}

test("no role takes all the places while another ready role has none", () => {
  const w = world(2);
  const n = rounds([w.role("builder", 9), w.role("chat", 1)], w.room);
  expect(n).toBe(2);
  expect(w.started).toEqual(["builder", "chat"]);
});

test("job order decides who starts when there are fewer places than ready roles", () => {
  const w = world(2);
  rounds([w.role("a", 9), w.role("b", 9), w.role("queue", 1)], w.room);
  expect(w.started).toEqual(["a", "b"]);
});

test("a one-lane role leaves the rounds and the others go on until the room ends", () => {
  const w = world(5);
  rounds([w.role("queue", 1), w.role("builder", 9), w.role("reviewer", 2)], w.room);
  expect(w.started).toEqual(["queue", "builder", "reviewer", "builder", "reviewer"]);
});

test("no room, no line", () => {
  const w = world(0);
  expect(rounds([w.role("queue", 1)], w.room)).toBe(0);
});
