/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message's menu (crates/hitmeup-desktop-core tests/message_menu.rs): what
// it offers on whose message; the link; the trace as rows; what a reply
// answers.

import { expect, test } from "bun:test";
import {
  itemLabel,
  items,
  link,
  replyLine,
  traceRows,
  traceTitle,
  withReplies,
} from "../src/message-menu.ts";
import { messageRow } from "../src/present.ts";

function row(from: [string, string], pinned: boolean, deleted: boolean) {
  const m: Record<string, unknown> = {
    id: "01J9ABCDQ4",
    from: { name: from[0], kind: from[1] },
    body: "hi",
    created_at: "2026-11-17T09:43:00Z",
    pinned,
  };
  if (deleted) m.deleted = { by: from[0] };
  return messageRow(m, 0, false);
}

const names = (xs: ReturnType<typeof items>) =>
  xs.map((i) => (i.item === "pin" ? `pin:${i.on}` : i.item));

test("what the menu offers", () => {
  expect(names(items(row(["alex", "human"], false, false), "alex", false))).toEqual([
    "reply",
    "pin:true",
    "trace",
    "copy_link",
  ]);
  expect(names(items(row(["bob", "human"], true, false), "alex", false))).toEqual([
    "reply",
    "pin:false",
    "copy_link",
  ]);
  // An agent named like the viewer is not the viewer.
  expect(names(items(row(["alex", "agent"], false, false), "alex", false))).toEqual([
    "reply",
    "pin:true",
    "copy_link",
  ]);
  expect(names(items(row(["bob", "human"], false, true), "alex", false))).toEqual(["copy_link"]);
  expect(itemLabel({ item: "pin", on: true }, "#ops")[0]).toBe("Pin to #ops");
  expect(itemLabel({ item: "trace" }, "#ops")[1]).toBe("you sent it");
});

test("the link and the trace title", () => {
  expect(link("shop", "#ops", "01J9ABCDQ4")).toBe("hitmeup:shop/#ops/01J9ABCDQ4");
  expect(traceTitle("builder", "01J9ABCDQ4", "#ops")).toBe("builder's message 01J9…Q4 in #ops");
});

test("the trace as rows", () => {
  const t = {
    items: [
      {
        recipient: { name: "alex" },
        attention: "passive",
        reason: "member",
        state: "read",
        read_at: "2026-11-17T09:44:00Z",
      },
      {
        recipient: { name: "bob" },
        attention: "wake",
        reason: "reply",
        state: "acked",
        acked_at: "2026-11-17T09:50:00Z",
      },
      {
        recipient: { name: "reviewer" },
        attention: "wake",
        reason: "%developer",
        state: "delivered",
      },
      { recipient: { name: "ci" }, attention: "wake", state: "pending", retired: "paused" },
    ],
  };
  expect(traceRows(t, 0)).toEqual([
    ["alex", "quiet", "read 09:44"],
    ["bob", "wake (reply)", "acked 09:50"],
    ["reviewer", "wake (%developer)", "delivered"],
    ["ci", "wake", "pending (retired: paused)"],
  ]);
  expect(traceRows({}, 0)).toEqual([]);
});

test("what a reply answers, in one safe line", () => {
  const base = { from: { name: "bob", kind: "human" }, created_at: "2026-11-17T09:41:00Z" };
  let r = messageRow({ ...base, id: "m1", body: "line one\nline‮ two​  ok ✅" }, 0, false);
  expect(replyLine(r)).toBe("bob · 09:41 — line one line two ok ✅");
  r = messageRow({ ...base, id: "m2", body: "x".repeat(200) }, 0, false);
  expect([...replyLine(r)].filter((c) => c === "x").length).toBe(60);
  r = messageRow({ ...base, id: "m3", body: null, deleted: { by: "retention" } }, 0, false);
  expect(replyLine(r)).toBe("bob's message, no longer kept");
});

test("a reply says what it answers", () => {
  const q = {
    id: "Q",
    from: { name: "alex", kind: "human" },
    body: "OK to roll out to prod?",
    created_at: "2026-11-17T09:43:00Z",
  };
  const a = {
    id: "A",
    from: { name: "builder", kind: "agent" },
    reply_to: "Q",
    body: "yes",
    created_at: "2026-11-17T09:44:00Z",
  };
  const far = {
    id: "B",
    from: { name: "builder", kind: "agent" },
    reply_to: "OLD",
    body: "also",
    created_at: "2026-11-17T09:45:00Z",
  };
  const rows = [q, a, far].map((m) => messageRow(m, 0, false));
  withReplies(rows);
  expect(rows[0]?.reply).toBeNull();
  expect(rows[1]?.reply).toBe("alex · 09:43 — OK to roll out to prod?");
  expect(rows[2]?.reply).toBe("a message not shown here");
});
