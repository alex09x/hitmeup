/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent panel in a narrow window: its toggle opens it over the
// transcript and closes it again (the stylesheet shows the toggle there
// only); the open state is the panel's, kept across drawings.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { builderDm, openDm } from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";

test("the agent panel's toggle opens and closes it", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  expect(r.find("agent-panel")?.classList.contains("open")).toBe(false);
  expect(r.find("agent-panel-toggle")?.getAttribute("aria-expanded")).toBe("false");
  r.click("agent-panel-toggle");
  expect(r.find("agent-panel")?.classList.contains("open")).toBe(true);
  expect(r.find("agent-panel-toggle")?.getAttribute("aria-expanded")).toBe("true");
  // Its parts are still there to read.
  expect(r.find("Profile")).not.toBeNull();
  r.click("agent-panel-toggle");
  expect(r.find("agent-panel")?.classList.contains("open")).toBe(false);
});

test("the closed strip is all the toggle's", async () => {
  // happy-dom lays nothing out: the stylesheet is what gives the 40px strip's toggle its room.
  const css = (await Bun.file(join(import.meta.dir, "../assets/boards.css")).text()).replace(
    /\s+/g,
    " ",
  );
  const narrow = css.slice(css.lastIndexOf("@media (max-width: 1000px)"));
  const rule = (sel: string) =>
    narrow.match(new RegExp(`(?:\\{|[}/]) ${sel} \\{([^}]*)\\}`))?.[1] ?? "";
  expect(rule("\\.agent-panel")).toContain("width: 40px");
  expect(rule("\\.agent-panel:not\\(\\.open\\)")).toContain("padding: 0");
  expect(rule("\\.agent-panel > \\.panel-toggle")).toContain("width: 100%");
});
