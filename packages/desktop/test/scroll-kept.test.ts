/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desk is drawn anew on every change (src/ui/desk-scroll.ts): a list
// that scrolls and still shows the same (the agent panel, a board, the
// sidebar) keeps where the person scrolled it; one that shows something else
// starts at its top.

import { expect, test } from "bun:test";
import { showProjects } from "../src/ui/desk-projects.ts";
import { builderDm, inDm, load, openDm } from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";
import { group, type Rig } from "./support.ts";

const at = (r: Rig, selector: string) => r.desk.el.querySelector<HTMLElement>(selector);

/** The person scrolls list `selector` to `top`. */
function scrollTo(r: Rig, selector: string, top: number): void {
  const el = at(r, selector);
  if (el === null) throw new Error(`no ${selector}`);
  el.scrollTop = top;
  el.dispatchEvent(new r.win.Event("scroll") as unknown as Event);
}

const narrow = (r: Rig) => {
  r.win.matchMedia = ((q: string) => ({
    matches: q.includes("max-width"),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof r.win.matchMedia;
};

test("the agent panel keeps its scroll across draws", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild arm64")]);
  openDm(r);
  const panel = at(r, ".agent-panel > .scroll");
  scrollTo(r, ".agent-panel > .scroll", 120);
  r.desk.draw();
  const again = at(r, ".agent-panel > .scroll");
  expect(again).not.toBe(panel);
  expect(again?.scrollTop).toBe(120);
  // Drawn twice more: still there.
  r.desk.draw();
  r.desk.draw();
  expect(at(r, ".agent-panel > .scroll")?.scrollTop).toBe(120);
});

test("in a narrow window the closed agent panel keeps the scroll it had when open", () => {
  const [r] = boardsRig([builderDm()]);
  narrow(r);
  openDm(r);
  r.click("agent-panel-toggle");
  scrollTo(r, ".agent-panel > .scroll", 90);
  // Closed: hidden, it reads 0 there (and says nothing); drawn while closed, then opened again.
  r.click("agent-panel-toggle");
  const closed = at(r, ".agent-panel > .scroll");
  if (closed !== null) closed.scrollTop = 0;
  r.desk.draw();
  r.click("agent-panel-toggle");
  expect(at(r, ".agent-panel > .scroll")?.scrollTop).toBe(90);
});

test("a board keeps its scroll while shown; another board, and the first one again, start at the top", () => {
  const [r] = boardsRig([group("G", "ops")]);
  showProjects(r.desk);
  r.desk.draw();
  scrollTo(r, ".pane-body", 80);
  r.desk.draw();
  expect(at(r, ".pane-body")?.scrollTop).toBe(80);
  r.desk.pane = { pane: "you" };
  r.desk.draw();
  expect(at(r, ".pane-body")?.scrollTop ?? 0).toBe(0);
  // Only the newest subject of a list is kept.
  showProjects(r.desk);
  r.desk.draw();
  expect(at(r, ".pane-body")?.scrollTop ?? 0).toBe(0);
});

test("a list not drawn forgets its place: For You after a chat starts at its top", () => {
  const [r] = boardsRig([group("G", "ops")]);
  r.desk.pane = { pane: "for_you" };
  r.desk.draw();
  scrollTo(r, ".pane-body", 70);
  r.desk.draw();
  expect(at(r, ".pane-body")?.scrollTop).toBe(70);
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group");
  r.desk.pane = { pane: "chat", row: ops };
  r.desk.draw();
  r.desk.pane = { pane: "for_you" };
  r.desk.draw();
  expect(at(r, ".pane-body")?.scrollTop ?? 0).toBe(0);
});

test("the focus put back does not scroll a list back to it", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild arm64")]);
  openDm(r);
  // A control of the panel drawn in a wide window too (not the narrow strip's toggle).
  const button = r.desk.el.querySelector<HTMLElement>(
    '.agent-panel button:not([data-test="agent-panel-toggle"])',
  );
  if (button === null) throw new Error("no button in the panel");
  let scrolled = 0;
  button.focus();
  scrollTo(r, ".agent-panel > .scroll", 200);
  // Every focus asked on a draw says whether it may scroll.
  const proto = (r.win as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement.prototype;
  const was = proto.focus;
  proto.focus = function (this: HTMLElement, o?: FocusOptions) {
    if (o?.preventScroll !== true) scrolled += 1;
    return was.call(this, o);
  };
  try {
    r.desk.draw();
  } finally {
    proto.focus = was;
  }
  expect(scrolled).toBe(0);
  expect(at(r, ".agent-panel > .scroll")?.scrollTop).toBe(200);
});
