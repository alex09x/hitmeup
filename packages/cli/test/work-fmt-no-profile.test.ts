/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket card with `no_profile` is marked `waits: no check profile` in the
// list and the board, with the edit command under its line, also next to
// another mark.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const CMD = "hmu -p shop ticket edit site#1 --profile web";
const t = { name: "site#1", state: "ready", title: "Page", no_profile: true, no_profile_do: CMD };
const view = (ticket: Record<string, unknown>) => ({
  requests: [{ code: "site", state: "building", chat: "#ops", title: "Site", tickets: [ticket] }],
});

test("the mark and the edit command show in the board", () => {
  const out = fmt.board(view(t), undefined, false);
  expect(out).toContain("(waits: no check profile)");
  expect(out).toContain(`    ${CMD}\n`);
});

test("the mark follows another mark, and the command stays", () => {
  const out = fmt.board(view({ ...t, waits: "person" }), undefined, false);
  expect(out).toContain("(waits for a person; waits: no check profile)");
  expect(out).toContain(CMD);
});

test("a card without the field shows neither", () => {
  const out = fmt.board(
    view({ ...t, no_profile: undefined, no_profile_do: undefined }),
    undefined,
    false,
  );
  expect(out).not.toContain("no check profile");
  expect(out).not.toContain("ticket edit");
});
