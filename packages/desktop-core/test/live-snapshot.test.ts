/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live state as plain JSON data, for the window's copy: a snapshot
// survives JSON whole, builds an equal state, and that copy reads and
// changes as the original does.

import { expect, test } from "bun:test";
import { Live } from "../src/live-load.ts";
import { frame, item, key, msg, page } from "./live-support.ts";

/** A live state with a bit of everything: an epoch, a chat, things for you, an open load with kept changes, a context and cursor. */
function busy(): Live {
  const l = new Live();
  l.setContext(["inbox", "project:P"]);
  l.newEpoch();
  l.finishInbox(l.beginInbox(), [page([item(msg("m1", 1, "first"))])], true);
  l.finishChat(l.beginChat(key), page([msg("m1", 1, "first"), msg("m2", 2, "second")]));
  l.retainProjects(["P"]);
  l.beginChat(["P", "group:H"]);
  l.apply({ ...frame("message.created", msg("m3", 3, "third")), cursor: "c7" });
  return l;
}

test("a snapshot is plain JSON and builds an equal live state", () => {
  const l = busy();
  const s = l.snapshot();
  // Plain data: JSON keeps all of it.
  expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  const copy = Live.from(JSON.parse(JSON.stringify(s)));
  expect(copy.snapshot()).toEqual(s);
  expect([copy.cursor(), copy.forYouChecked, copy.forYouMore, copy.kept()]).toEqual([
    "c7",
    true,
    true,
    1,
  ]);
  expect(copy.chat(key)?.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
  expect(copy.forYou().map((f) => f.message_id)).toEqual(["m1"]);
});

test("a snapshot is a copy, both ways", () => {
  const l = busy();
  const s = l.snapshot();
  l.apply(frame("message.created", msg("m4", 4, "later")));
  // The snapshot does not change with the original.
  expect(Live.from(s).chat(key)?.length).toBe(3);
  const copy = Live.from(s);
  copy.dropChat(key);
  // Nor with a copy built from it.
  expect(s.chats.length).toBe(1);
  // And a copy follows frames as the original does.
  const again = Live.from(l.snapshot());
  again.apply(frame("message.created", msg("m5", 5, "copy")));
  l.apply(frame("message.created", msg("m5", 5, "copy")));
  expect(again.snapshot()).toEqual(l.snapshot());
});

test("an empty live state round-trips", () => {
  const s = new Live().snapshot();
  expect(s).toEqual({
    context: null,
    cursor: null,
    for_you: [],
    chats: [],
    log: [],
    applied: 0,
    open: [],
    epoch: 0,
    loads: 0,
    latest: [],
    allowed: null,
    for_you_more: false,
    for_you_checked: false,
  });
  expect(Live.from(s).snapshot()).toEqual(s);
});
