/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Authoritative loads into the live state (crates/hitmeup-desktop-core/
// tests/live_loads.rs): a snapshot replaces what it covers; a newer change
// wins over an older page; what came while a page was on its way is kept,
// for that target only; a stale load changes nothing; a new epoch hides
// cached chats until they are checked again; a given-up load keeps nothing;
// the rows stay oldest first with one safe preview.

import { expect, test } from "bun:test";
import { preview } from "@hitmeup/proto";
import { Live } from "../src/live-load.ts";
import { frame, idsOf, item, key, key2, msg, msgIn, page, rows } from "./live-support.ts";

const notice = (id: string, seq: number) =>
  frame("notice", {
    message_id: id,
    project_id: "P",
    chat: "ops",
    preview: "new",
    seq,
    created_at: `2026-11-17T12:00:${String(seq).padStart(2, "0")}Z`,
  });

const ids = (l: Live) => idsOf(l, key);

function inbox(l: Live, items: unknown[]) {
  expect(l.finishInbox(l.beginInbox(), [page(items)])).toBe(true);
}

function chat(l: Live, items: unknown[], before?: number) {
  expect(l.finishChat(l.beginChat(key), page(items), before)).toBe(true);
}

const deleted = (id: string) =>
  frame("message.deleted", { message_id: id, chat: "G", deleted: { by: "B", at: "t" } });

test("a snapshot replaces what it covers", () => {
  const l = new Live();
  inbox(l, [item(msg("m1", 1, "a")), item(msg("m2", 2, "b"))]);
  expect(rows(l)).toEqual(["m1", "m2"]);
  // A fresh, empty inbox.
  inbox(l, []);
  expect(l.forYou()).toEqual([]);
  chat(
    l,
    [1, 2, 3, 4, 5].map((n) => msg(`m${n}`, n, "x")),
  );
  chat(l, [msg("m3", 3, "x"), msg("m4", 4, "x")]);
  // The newest range replaced.
  expect(ids(l)).toEqual(["m1", "m2", "m3", "m4"]);
  chat(l, [msg("m1", 1, "x")], 3);
  // An older page's range only.
  expect(ids(l)).toEqual(["m1", "m3", "m4"]);
  l.dropChat(key);
  expect(l.chat(key)).toBeUndefined();
});

test("a newer change wins over an older page", () => {
  const l = new Live();
  chat(l, [msg("m1", 1, "a"), msg("m2", 2, "b")]);
  const load = l.beginChat(key);
  l.apply(deleted("m1"));
  l.apply(frame("message.edited", msg("m2", 2, "b, edited")));
  l.apply(frame("message.pinned", { message_id: "m2", chat: "G", pinned: true, by: "A" }));
  expect(l.finishChat(load, page([msg("m1", 1, "a"), msg("m2", 2, "b")]))).toBe(true);
  const c = l.chat(key) ?? [];
  // The deletion wins.
  expect([c[0]?.body, c[0]?.deleted === null]).toEqual([null, false]);
  expect([c[1]?.body, c[1]?.pinned]).toEqual(["b, edited", true]);
  const inboxLoad = l.beginInbox();
  l.apply(frame("delivery.updated", { message_id: "m2", state: "acked" }));
  expect(l.finishInbox(inboxLoad, [page([item(msg("m2", 2, "b"))])])).toBe(true);
  // The ack wins.
  expect(l.forYou()).toEqual([]);
});

test("what came during a load is kept", () => {
  const l = new Live();
  const load = l.beginChat(key);
  l.apply(frame("message.created", msg("m3", 3, "late")));
  expect(l.finishChat(load, page([msg("m1", 1, "a")]))).toBe(true);
  expect(ids(l)).toEqual(["m1", "m3"]);
  const inboxLoad = l.beginInbox();
  l.apply(notice("m9", 9));
  expect(l.finishInbox(inboxLoad, [page([item(msg("m1", 1, "a"))])])).toBe(true);
  expect(rows(l)).toEqual(["m1", "m9"]);
});

test("a stale load changes nothing", () => {
  const l = new Live();
  // Begun while readable; then refused and dropped; then the old answer.
  const old = l.beginChat(key);
  l.dropChat(key);
  expect(l.finishChat(old, page([msg("m1", 1, "private")]))).toBe(false);
  // No private body back.
  expect(l.chat(key)).toBeUndefined();
  // Two snapshots finishing newest first: the older one is ignored.
  const first = l.beginInbox();
  const second = l.beginInbox();
  expect(l.finishInbox(second, [page([item(msg("m2", 2, "new"))])])).toBe(true);
  expect(l.finishInbox(first, [page([item(msg("m1", 1, "old"))])])).toBe(false);
  expect(rows(l)).toEqual(["m2"]);
  // Begun before a reconnect: ignored after it.
  const before = l.beginInbox();
  l.newEpoch();
  expect(l.finishInbox(before, [page([item(msg("m1", 1, "old"))])])).toBe(false);
  expect(l.forYou()).toEqual([]);
});

test("a new epoch shows no unchecked work", () => {
  const l = new Live();
  inbox(l, [item(msg("m1", 1, "the private plan"))]);
  l.newEpoch();
  // Before the new inbox load finishes, and after it failed: nothing old.
  const load = l.beginInbox();
  expect([l.forYou().length, l.forYouIn("P")]).toEqual([0, 0]);
  l.abandon(load);
  expect([l.forYou().length, l.forYouIn("P")]).toEqual([0, 0]);
  // A notice from this connect shows; then the load gives the rest.
  l.apply(notice("m3", 3));
  expect(rows(l)).toEqual(["m3"]);
  inbox(l, [item(msg("m2", 2, "still yours")), item(msg("m3", 3, "new"))]);
  expect(rows(l)).toEqual(["m2", "m3"]);
});

test("a new epoch hides cached chats until checked again", () => {
  const l = new Live();
  chat(l, [msg("m1", 1, "before the join")]);
  l.newEpoch();
  // Not shown until checked again.
  expect(l.chat(key)).toBeUndefined();
  // Left and rejoined a from_join group: the newest page has only m2, and
  // m1 (older than it) must not survive.
  chat(l, [msg("m2", 2, "after the join")]);
  expect(ids(l)).toEqual(["m2"]);
});

test("a replay touches only its own target", () => {
  const l = new Live();
  // A chat load is open while a notice comes; a newer inbox snapshot
  // (without it: the work was retired) finishes first.
  const chatLoad = l.beginChat(key);
  l.apply(notice("m7", 7));
  inbox(l, []);
  expect(l.finishChat(chatLoad, page([]))).toBe(true);
  // The chat's replay doesn't bring work back.
  expect(l.forYou()).toEqual([]);
  // Two chats: an edit to H while G loads; H's newer page wins.
  expect(l.finishChat(l.beginChat(key2), page([msgIn("H", "h1", 1, "first")]))).toBe(true);
  const loadG = l.beginChat(key);
  l.apply(frame("message.edited", msgIn("H", "h1", 1, "edited")));
  const loadH = l.beginChat(key2);
  expect(l.finishChat(loadH, page([msgIn("H", "h1", 1, "edited, then again")]))).toBe(true);
  expect(l.finishChat(loadG, page([]))).toBe(true);
  expect(l.chat(key2)?.[0]?.body).toBe("edited, then again");
  expect(idsOf(l, key2)).toEqual(["h1"]);
});

test("a given-up load keeps nothing", () => {
  const l = new Live();
  const load = l.beginChat(key);
  l.apply(notice("m1", 1));
  expect(l.kept()).toBe(1);
  // Its task was given up (Rust drops it; here its owner abandons it).
  l.abandon(load);
  for (let n = 2; n < 200; n++) l.apply(notice(`m${n}`, n % 60));
  expect(l.kept()).toBe(0);
});

test("for you is oldest first across pages and notices", () => {
  const l = new Live();
  const load = l.beginInbox();
  const p1 = page([item(msg("m3", 3, "c")), item(msg("m2", 2, "b"))]);
  const p2 = page([item(msg("m1", 1, "a"))]);
  expect(l.finishInbox(load, [p1, p2])).toBe(true);
  expect(rows(l)).toEqual(["m1", "m2", "m3"]);
  const n = {
    message_id: "q1",
    project_id: "Q",
    chat: "dm",
    preview: "x",
    seq: 50,
    created_at: "2026-11-17T12:00:01.500Z",
  };
  l.apply({ type: "notice", cursor: "c", project_id: "Q", data: n });
  expect(rows(l)).toEqual(["m1", "q1", "m2", "m3"]);
});

test("previews are the same safe line from the inbox and from a notice", () => {
  const body = "red \u001b[31mALERT\u001b[0m\u202eevil\u200bzero\nnext line ünïcode";
  const safe = preview(body);
  expect([safe.includes("\u001b"), safe.includes("\u202e"), safe.includes("\u200b")]).toEqual([
    false,
    false,
    false,
  ]);
  expect(safe).toContain("ünïcode");
  const l = new Live();
  inbox(l, [item(msg("m1", 1, body))]);
  expect(l.forYou()[0]?.preview).toBe(safe);
  const k = new Live();
  const n = {
    message_id: "m1",
    project_id: "P",
    chat: "ops",
    preview: body,
    seq: 1,
    created_at: "2026-11-17T12:00:01Z",
  };
  k.apply(frame("notice", n));
  expect(k.forYou()[0]?.preview).toBe(safe);
});
