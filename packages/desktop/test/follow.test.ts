/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The transcript follows its newest message (crates/hitmeup-desktop
// tests/follow.rs): a chat opens at its end; a new message scrolls there when
// the person was at the end or wrote it; someone reading older messages stays
// put; another pane leaves it alone and the chat reopens at its end. happy-dom
// lays nothing out, so the transcript here is a scroller of known sizes, each
// message 40 px in a 400 px view.

import { expect, test } from "bun:test";
import type { MessageRow } from "@hitmeup/desktop-core/src/present.ts";
import { Follow } from "../src/ui/desk-follow.ts";

const KEY: [string, string] = ["P", "group:G"];

/** `n` messages, the last from `last`. */
const rows = (n: number, last: string) =>
  Array.from(
    { length: n },
    (_, i) => ({ id: `m${i + 1}`, sender: i + 1 === n ? last : "bob" }) as MessageRow,
  );

/** A scroller showing `n` messages, scrolled to `top` (kept across draws, as the element is drawn anew). */
function scroller(n: number, top: number) {
  const listeners: (() => void)[] = [];
  const el = {
    scrollHeight: n * 40,
    clientHeight: 400,
    scrollTop: top,
    addEventListener: (_: string, f: () => void) => void listeners.push(f),
    scroll(to: number) {
      el.scrollTop = to;
      for (const f of listeners) f();
    },
  };
  return el;
}

/** Draw `n` messages (the last from `last`): the scroller as it is now drawn. */
function draw(f: Follow, n: number, last: string) {
  f.before(KEY, rows(n, last), "alex");
  const el = scroller(n, f.top);
  f.drawn(el as unknown as HTMLElement);
  return el;
}

test("the transcript follows new messages unless reading older ones", () => {
  const f = new Follow();
  draw(f, 60, "bob");
  expect(f.atEnd()).toBe(true);
  // Reading older messages: a new one from bob leaves them there.
  draw(f, 60, "bob").scroll(0);
  expect(f.atEnd()).toBe(false);
  draw(f, 61, "bob");
  expect(f.atEnd()).toBe(false);
  // The person's own message: to the end.
  draw(f, 62, "alex");
  expect(f.atEnd()).toBe(true);
  // At the end, a new one from bob: followed.
  draw(f, 63, "bob");
  expect(f.atEnd()).toBe(true);
});

test("another pane scrolls on its own and a chat reopens at its end", () => {
  const f = new Follow();
  draw(f, 60, "bob");
  draw(f, 60, "bob").scroll(0);
  expect(f.atEnd()).toBe(false);
  // Another pane: the transcript's scroll is left alone.
  f.left();
  expect(f.atEnd()).toBe(false);
  // Back to the chat: it opens at its end.
  draw(f, 60, "bob");
  expect(f.atEnd()).toBe(true);
});
