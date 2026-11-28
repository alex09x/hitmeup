/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A long device list stays reachable (crates/hitmeup-desktop
// tests/agent_dm_fences.rs a_long_device_list_scrolls_into_view). happy-dom
// lays nothing out, so the test checks what makes it scroll: every device is
// in the panel's scrolling part, under the profile link, which stays outside
// it; the stylesheet gives that part its overflow.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { named } from "../src/ui/dom.ts";
import { builderDm, deviceGens, devicesAs, devicesOf, openDm } from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";

test("a long device list is in the panel's scrolling part", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  const names = Array.from({ length: 60 }, (_, i) => `d${i}`);
  devicesAs(r, deviceGens(r.asked())[0] ?? 0, { ok: true, value: devicesOf(names) });
  const panel = r.find("agent-panel");
  const scroll = panel?.querySelector(".scroll");
  if (panel === null || panel === undefined || scroll === null || scroll === undefined)
    throw new Error("no panel");
  for (const n of ["d0", "d59"]) expect(scroll.contains(named(panel, `device-${n}`))).toBe(true);
  expect(scroll.contains(named(panel, "Profile"))).toBe(false);
});

test("the stylesheet lets that part scroll", async () => {
  // It takes what height is left and scrolls; the panel is a column that may shrink.
  const css = (await Bun.file(join(import.meta.dir, "../assets/boards.css")).text()).replace(
    /\s+/g,
    " ",
  );
  const rule = (sel: string) => css.match(new RegExp(`(?:^|[}/]) ${sel} \\{([^}]*)\\}`))?.[1] ?? "";
  expect(rule("\\.agent-panel > \\.scroll")).toContain("overflow-y: auto");
  expect(rule("\\.agent-panel > \\.scroll")).toContain("min-height: 0");
  expect(rule("\\.agent-panel")).toContain("flex-direction: column");
  expect(rule("\\.agent-panel")).toContain("min-height: 0");
});
