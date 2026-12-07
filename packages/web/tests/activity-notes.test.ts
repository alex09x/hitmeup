/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run's activity view: whole notes, the open/close control, the short check card.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {readFileSync} from "node:fs";
import {installDom} from "./fake-dom";

const {story} = await import("../assets/work/run-activity.ts");
const {activityBody} = await import("../assets/work/activity-view.mjs");
const {scriptName} = await import("../assets/work/activity-rows.mjs");

const T0 = Date.parse("2026-12-06T10:00:00Z");
const at = (s: number) => T0 + s * 1000;
const CHECK = ["/usr/bin/env", "HOME=/Users/alex", "USER=alex", "/Users/alex/demo/check-hitmeup-ts.sh"];
const LINE = CHECK.join(" ");
const WHOLE = "First line of the note.\nSecond line.\nThird line.\nFourth line with the end.";

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const run = (entries: object[], checks: object[] = []) => ({
  created_at: new Date(T0).toISOString(), ended_at: new Date(at(100)).toISOString(),
  activity: {source: "claude_stream", total: entries.length, entries}, facts: {checks},
});
const notes = (output?: string) => [
  {n: 1, at: at(1), kind: "message", title: "First line of the note.", state: "", ...(output === undefined ? {} : {output})},
  {n: 2, at: at(2), kind: "command", title: "ls", state: "done", output: "a"},
];

test("a note is the whole text of its entry's output; an old Run shows the title", () => {
  const whole = story(notes(WHOLE) as any, [], at(9));
  expect(whole.steps[0]!.note).toBe(WHOLE);
  const old = story(notes() as any, [], at(9));
  expect(old.steps[0]!.note).toBe("First line of the note.");
  const body = activityBody(run(notes()), false);
  expect(body.querySelector(".act-note")!.textContent).toBe("First line of the note.");
});

test("the whole note is in the page; the closed step clamps it to two lines in CSS", () => {
  const body = activityBody(run(notes(WHOLE)), false);
  const step = body.querySelector(".act-step")!;
  expect(step.querySelector(".act-note")!.textContent).toBe(WHOLE);
  const css = readFileSync(new URL("../assets/work/activity.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.act-step:not\(\[open\]\) \.act-note \{[^}]*-webkit-line-clamp: 2/);
  expect(css).toMatch(/\.act-note \{[^}]*white-space: pre-wrap/);
  // An open step has no clamp rule of its own.
  expect(css).not.toMatch(/\.act-step\[open\] \.act-note \{[^}]*line-clamp/);
});

test("the open/close control is visible, has hover and focus states and a focusable head", () => {
  const body = activityBody(run(notes(WHOLE)), false);
  const head = body.querySelector("summary.act-head")!;
  expect(head.tagName).toBe("SUMMARY");
  expect(head.getAttribute("tabindex")).toBe("0");
  expect(head.querySelector(".act-toggle")).not.toBeNull();
  const css = readFileSync(new URL("../assets/work/activity.css", import.meta.url), "utf8");
  expect(css).toContain(".act-toggle {");
  expect(css).toContain(".act-head:hover .act-toggle");
  expect(css).toContain(".act-head:focus-visible .act-toggle");
  expect(css).toContain('content: "Show actions');
  expect(css).toContain('content: "Hide actions');
  expect(css).not.toContain('content: "▸ "');
});

test("scriptName drops env, VAR=value words and the folder", () => {
  expect(scriptName(LINE)).toBe("check-hitmeup-ts.sh");
  expect(scriptName("bash /x/y/check.sh --fast")).toBe("check.sh");
  expect(scriptName("/bin/check")).toBe("check");
  expect(scriptName("sh -c bun test")).toBe("sh");
});

test("a check card shows the script name and the full line as hover text", () => {
  const entries = [{n: 1, at: at(1), kind: "command", title: LINE, state: "done", output: "ok"}];
  const body = activityBody(run(entries, [{argv: CHECK, exit: 0, secs: 4, shown: LINE}]), false);
  const card = body.querySelector(".act-check")!;
  expect(card.querySelector(".act-check__cmd")!.textContent).toBe("check-hitmeup-ts.sh");
  expect(card.title).toBe(LINE);
  // An older fact has no `shown`: the command text gives the same.
  const old = activityBody(run(entries, [{argv: CHECK, exit: 0, secs: 4}]), false).querySelector(".act-check")!;
  expect(old.querySelector(".act-check__cmd")!.textContent).toBe("check-hitmeup-ts.sh");
  expect(old.title).toBe(LINE);
});

test("failed and skipped check cards keep their statuses", () => {
  const entries = [{n: 1, at: at(1), kind: "command", title: LINE, state: "failed", output: "1 fail"}];
  const facts = [{argv: CHECK, exit: 1, secs: 3, entry: 1}, {argv: ["/bin/last"], skipped: true}];
  const cards = activityBody(run(entries, facts), false).querySelectorAll(".act-check");
  expect(cards.map(c => c.className)).toEqual(["act-check act-check--failed", "act-check act-check--skipped"]);
  expect(cards[0]!.textContent).toContain("Check failed");
  expect(cards[0]!.querySelector(".act-check__cmd")!.textContent).toBe("check-hitmeup-ts.sh");
  expect(cards[1]!.textContent).toContain("Check skipped");
  expect(cards[1]!.querySelector(".act-check__cmd")!.textContent).toBe("last");
});
