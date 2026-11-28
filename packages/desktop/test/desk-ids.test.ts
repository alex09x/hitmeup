/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shell's desk numbers (src/shell/desk-ids.ts): the network process sees
// a number per desk that never comes again; an answer for a desk the page
// no longer runs never reaches the page, and a replaced page's desks stop.

import { expect, test } from "bun:test";
import { DeskIds, isDeskStop } from "../src/shell/desk-ids.ts";

const j = (x: unknown) => JSON.stringify(x);
const read = (lines: string[]) => lines.map((l) => JSON.parse(l));
const answer = (desk: number) =>
  j({ k: "desk", desk, ev: { e: "board_link", result: { ok: true } } });

test("each desk the page starts gets a number of its own, both ways", () => {
  const ids = new DeskIds();
  expect(read(ids.toNet(j({ k: "desk_start", desk: 1 })))).toEqual([{ k: "desk_start", desk: 1 }]);
  expect(read(ids.toNet(j({ k: "desk", desk: 1, cmd: { c: "board" } })))).toEqual([
    { k: "desk", desk: 1, cmd: { c: "board" } },
  ]);
  expect(JSON.parse(ids.toPage(answer(1)) as string).desk).toBe(1);
  // Lines of no desk pass as they are.
  const hello = j({ k: "hello", appearance: "dark" });
  expect(ids.toNet(hello)).toEqual([hello]);
  expect(ids.toPage(hello)).toBe(hello);
  expect(ids.toPage("not json")).toBe("not json");
});

test("a stopped desk's late answer never reaches the page, even under its number again", () => {
  const ids = new DeskIds();
  ids.toNet(j({ k: "desk_start", desk: 1 }));
  expect(read(ids.toNet(j({ k: "desk_stop", desk: 1 })))).toEqual([{ k: "desk_stop", desk: 1 }]);
  expect(ids.toPage(answer(1))).toBeUndefined();
  // The page counts from 1 again (a reload): the network process sees a new number.
  expect(read(ids.toNet(j({ k: "desk_start", desk: 1 })))).toEqual([{ k: "desk_start", desk: 2 }]);
  expect(ids.toPage(answer(1))).toBeUndefined();
  expect(JSON.parse(ids.toPage(answer(2)) as string).desk).toBe(1);
  // A desk's answer that names no desk goes nowhere.
  expect(
    ids.toPage(j({ k: "desk", ev: { e: "board_link", result: { ok: true } } })),
  ).toBeUndefined();
  // A desk's command without a number the shell can keep is never sent.
  for (const desk of ["1", null, 1.5]) expect(ids.toNet(j({ k: "desk_start", desk }))).toEqual([]);
  // A command of a desk not running goes nowhere.
  expect(ids.toNet(j({ k: "desk", desk: 7, cmd: {} }))).toEqual([]);
});

test("a desk started again stops the earlier one; a replaced page's desks all stop", () => {
  const ids = new DeskIds();
  ids.toNet(j({ k: "desk_start", desk: 1 }));
  expect(read(ids.toNet(j({ k: "desk_start", desk: 1 })))).toEqual([
    { k: "desk_stop", desk: 1 },
    { k: "desk_start", desk: 2 },
  ]);
  expect(ids.toPage(answer(1))).toBeUndefined();
  ids.toNet(j({ k: "desk_start", desk: 5 }));
  expect(read(ids.reset())).toEqual([
    { k: "desk_stop", desk: 2 },
    { k: "desk_stop", desk: 3 },
  ]);
  expect(ids.toPage(answer(2))).toBeUndefined();
  expect(ids.toPage(answer(3))).toBeUndefined();
  expect(ids.reset()).toEqual([]);
});

test("a desk's stop is told apart (the board its sign-in opened goes with it)", () => {
  const ids = new DeskIds();
  ids.toNet(j({ k: "desk_start", desk: 1 }));
  const [stop] = ids.toNet(j({ k: "desk_stop", desk: 1 }));
  expect(isDeskStop(stop ?? "")).toBe(true);
  for (const l of [j({ k: "desk_start", desk: 1 }), j({ k: "hello" }), "not json"])
    expect(isDeskStop(l)).toBe(false);
});
