/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A chat list longer than the window (crates/hitmeup-desktop
// tests/desk_lists.rs): the footer stays out of the list, the list is the part
// that scrolls (CSS: .chats overflow-y: auto, the footer flex: none), and a
// row far down is reached and opened. happy-dom lays nothing out, so the
// structure is what is checked here; the pixels are the stylesheet's.

import { expect, test } from "bun:test";
import { named } from "../src/ui/dom.ts";
import { group, rig } from "./support.ts";

test("a long chat list scrolls and the footer stays", () => {
  const r = rig(Array.from({ length: 40 }, (_, i) => group(`G${i}`, `room${i}`)));
  r.desk.draw();
  const list = named(r.desk.el, "chats");
  const footer = named(r.desk.el, "footer");
  const last = named(r.desk.el, "chat-group:G39");
  if (list === null || footer === null || last === null) throw new Error("drawn");
  expect(list.contains(last)).toBe(true);
  expect(list.contains(footer)).toBe(false);
  expect(list.className).toBe("chats");
  r.asked();
  last.click();
  const opened = r.asked();
  expect(opened.length).toBe(1);
  expect(opened[0]?.c === "open" && opened[0].row.label).toBe("# room39");
});
