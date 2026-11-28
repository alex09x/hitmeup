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
