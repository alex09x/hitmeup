/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live state from hand-written frames (crates/hitmeup-desktop-core/
// tests/live_rules.rs and live_mutation.rs): things for you come once and go
// on an ack or a deletion; an edit refreshes its row; a loaded chat keeps
// `seq` order and each id once; a chat not loaded takes nothing; the cursor
// follows every frame of one set of subscriptions; an error frame keeps the
// server's fields; an edit or a deletion names its message.

import { expect, test } from "bun:test";
import { reconnectDelay } from "../src/follow.ts";
import { mutation } from "../src/live.ts";
import { Live } from "../src/live-load.ts";
import { rfc3339Ms } from "../src/live-rows.ts";
import { frame, key, msg } from "./live-support.ts";

const notice = (id: string, seq: number) => ({
  message_id: id,
  project_id: "P",
  chat: "ops",
  from_name: "bob",
  preview: "look",
  reason: "mention",
  seq,
  created_at: `2026-11-17T12:00:${String(seq).padStart(2, "0")}Z`,
});

function loaded(l: Live, items: unknown[]) {
  l.finishChat(l.beginChat(key), { items });
}

test("things for you come once and go on an ack or a deletion", () => {
  const l = new Live();
  const load = l.beginInbox();
  const wake = (m: unknown, more: object) => ({
    state: "delivered",
    retired: null,
    message: m,
    ...more,
  });
  const inbox = {
    items: [
      wake(msg("m1", 1, "first\nline"), { attention: "wake", reason: "dm" }),
      wake(msg("m2", 2, "fyi"), { attention: "passive" }),
      wake(msg("m3", 3, "old"), { attention: "wake", retired: "expired" }),
    ],
  };
  l.finishInbox(load, [inbox]);
  // Only live wake deliveries.
  expect(l.forYou().length).toBe(1);
  expect(l.forYou()[0]?.preview).toBe("first line");
  // Once.
  expect(l.apply(frame("notice", notice("m1", 1)))).toEqual({ kind: "none" });
  expect(l.apply(frame("notice", notice("m4", 4)))).toEqual({ kind: "for_you" });
  expect(l.forYouIn("P")).toBe(2);
  const read = frame("delivery.updated", { message_id: "m1", state: "read" });
  expect(l.apply(read)).toEqual({ kind: "none" });
  const acked = frame("delivery.updated", { message_id: "m1", state: "acked" });
  expect(l.apply(acked)).toEqual({ kind: "for_you" });
  const del = frame("message.deleted", {
    message_id: "m4",
    chat: "G",
    deleted: { by: "B", at: "t" },
  });
  expect(l.apply(del)).toEqual({ kind: "for_you" });
  expect(l.forYou()).toEqual([]);
});

test("an edit refreshes its row with or without its chat", () => {
  const l = new Live();
  l.apply(frame("notice", notice("m1", 1)));
  // The chat is not loaded: the row still changes.
  const e = frame("message.edited", msg("m1", 1, "fixed\ttext"));
  expect(l.apply(e)).toEqual({ kind: "for_you" });
  expect(l.forYou()[0]?.preview).toBe("fixed text");
  // Nothing new.
  expect(l.apply(e)).toEqual({ kind: "none" });
  loaded(l, [msg("m1", 1, "fixed\ttext")]);
  expect(l.apply(frame("message.edited", msg("m1", 1, "again")))).toEqual({
    kind: "both",
    chat: key,
  });
  expect(l.chat(key)?.[0]?.body).toBe("again");
});

test("a loaded chat keeps order and each message once", () => {
  const l = new Live();
  // Not loaded: only its place in the chat list may change.
  expect(l.apply(frame("message.created", msg("m9", 9, "x")))).toEqual({
    kind: "activity",
    project: "P",
  });
  expect(l.chat(key)).toBeUndefined();
  loaded(l, [msg("m3", 3, "c"), msg("m1", 1, "a")]);
  const c = frame("message.created", msg("m2", 2, "b"));
  expect(l.apply(c)).toEqual({ kind: "chat", chat: key });
  // A replay stays one.
  expect(l.apply(c)).toEqual({ kind: "chat", chat: key });
  expect(l.chat(key)?.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
  const c4 = { ...frame("message.created", msg("m4", 4, "d")), notice: notice("m4", 4) };
  expect(l.apply(c4)).toEqual({ kind: "both", chat: key });
  const p = frame("message.pinned", { message_id: "m3", chat: "G", pinned: true, by: "A" });
  expect(l.apply(p)).toEqual({ kind: "chat", chat: key });
  const d = frame("message.deleted", {
    message_id: "m4",
    chat: "G",
    deleted: { by: "B", at: "t" },
  });
  expect(l.apply(d)).toEqual({ kind: "both", chat: key });
  const chat = l.chat(key) ?? [];
  expect(chat[2]?.pinned).toBe(true);
  expect([chat[3]?.body, (chat[3]?.deleted as { by: string }).by]).toEqual([null, "B"]);
  expect(l.apply(frame("message.edited", msg("m8", 8, "z")))).toEqual({ kind: "none" });
});

test("the cursor belongs to one set of subscriptions", () => {
  const l = new Live();
  expect(l.setContext(["inbox", "chat:P/#g1"])).toBe(false);
  l.apply({ type: "heartbeat", cursor: "c9" });
  expect(l.cursor()).toBe("c9");
  // The same set, another order.
  expect(l.setContext(["chat:P/#g1", "inbox", "inbox"])).toBe(true);
  // Another set starts without it.
  expect(l.setContext(["inbox", "chat:P/#g2"])).toBe(false);
  expect(l.cursor()).toBeUndefined();
});

test("error frames keep the server's fields and an expired cursor goes", () => {
  const l = new Live();
  l.setContext(["inbox"]);
  l.apply({ type: "heartbeat", cursor: "c1" });
  const e = {
    type: "error",
    error: {
      code: "stream.cursor_expired",
      message: "old",
      retryable: false,
      refetch: true,
      retry_after_s: 7,
    },
  };
  const c = l.apply(e);
  if (c.kind !== "error") throw new Error("an error");
  expect([c.error.code, c.error.refetch, c.error.retry_after_s]).toEqual([
    "stream.cursor_expired",
    true,
    7,
  ]);
  expect(l.cursor()).toBeUndefined();
  const s = { type: "subscribed", subscriptions: ["inbox"] };
  expect(l.apply(s)).toEqual({ kind: "subscribed", subscriptions: ["inbox"] });
  expect([0, 1, 2, 3, 4, 5, 6, 7].map((n) => reconnectDelay(n) / 1000)).toEqual([
    1, 2, 4, 8, 16, 30, 30, 30,
  ]);
  expect(rfc3339Ms("1970-01-01T00:00:01.5Z")).toBe(1_500);
  expect(rfc3339Ms("2026-11-17T12:00:16Z") + 500).toBe(rfc3339Ms("2026-11-17T12:00:16.5Z"));
  expect(rfc3339Ms("garbage")).toBe(0);
});

test("edits and deletions name their message", () => {
  const edited = {
    type: "message.edited",
    project_id: "P",
    data: { id: "a9", chat: { kind: "group", id: "G" } },
  };
  const deleted = {
    type: "message.deleted",
    project_id: "P",
    data: { message_id: "a9", deleted: { by: "bob" } },
  };
  const created = { type: "message.created", project_id: "P", data: { id: "x" } };
  expect(mutation(edited)).toEqual(["P", "a9"]);
  expect(mutation(deleted)).toEqual(["P", "a9"]);
  expect(mutation(created)).toBeUndefined();
  // Even with nothing loaded, the frame is about a9: the caches change
  // nothing, the identity is still there for what shows it elsewhere.
  expect(new Live().apply(deleted)).toEqual({ kind: "none" });
});
