/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/inbox?active=true` (hitmeup-server tests/inbox_active.rs) lists
// only actionable deliveries: retired history (newer than an old live wake)
// never fills a page, so a bounded scan (the hooks') always reaches the live
// one.

import { expect, test } from "bun:test";
import { sentId } from "./lease-support.ts";
import { type Json, ok, team } from "./team.ts";

test("retired history never hides an older live wake", async () => {
  const t = await team();
  const live = await sentId(t, t.alex, { chat: "dm:@bob", body: "the old live one" });
  for (let i = 0; i < 3; i++) await t.sent(t.alex, { chat: "#ops", body: `@bob n${i}` });
  // Bob leaves #ops: those wakes are retired (history, never work).
  await t.leave("ops", "bob");
  const plain = await ok(t.get(t.bob, "/v1/inbox?attention=wake&limit=1"));
  // Without the filter the first page is spent on retired history.
  expect((plain.items as Json[]).some((i) => (i.message as Json).id === live)).toBe(false);
  expect(typeof plain.next).toBe("string");
  let cursor = "";
  const seen: string[] = [];
  for (;;) {
    const v = await ok(t.get(t.bob, `/v1/inbox?attention=wake&limit=1&active=true${cursor}`));
    for (const i of v.items as Json[]) {
      expect(i.retired ?? null).toBeNull();
      seen.push(String((i.message as Json).id));
    }
    if (typeof v.next !== "string") break;
    cursor = `&cursor=${v.next}`;
  }
  expect(seen).toEqual([live]);
  expect((await t.get(t.bob, "/v1/inbox?active=maybe")).status).toBe(400);
});
