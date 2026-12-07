/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The overview of a Run's activity as drawn: the row of numbers, the marks of
// the timeline, the filters and their flat lists, the files changed, the note
// of a cut head, and what a refresh keeps.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {Element, installDom} from "./fake-dom";

const {activityBody} = await import("../assets/work/activity-view.mjs");
const {sync, noteToggle} =await import("../assets/work/reconcile.mjs");

const T0 = Date.parse("2026-12-06T10:00:00Z");
const at = (s: number) => T0 + s * 1000;
const CHECK = ["/usr/bin/env", "HOME=/Users/alex", "/Users/alex/demo/check-ts.sh"];
let n = 0;
const e = (s: number, kind: string, title: string, state = "done", output?: string) =>
  ({n: ++n, at: at(s), kind, title, state, ...(output === undefined ? {} : {output})});

function sample() {
  n = 0;
  return [
    e(2, "command", "git status --short", "done", "x"),
    e(3, "read", "packages/web/a.mjs"),
    e(10, "message", "Editing now.\nSecond line.", ""),
    e(11, "edit", "packages/web/a.mjs"),
    e(12, "edit", "packages/web/a.mjs"),
    e(13, "edit", "packages/web/b.mjs"),
    e(20, "command", "bun test a", "failed", "1 fail"),
    e(300, "command", `${CHECK.join(" ")}`, "done", "pass"),
  ];
}

const run = (extra: object = {}) => ({
  id: "r1", created_at: new Date(T0).toISOString(), ended_at: new Date(at(500)).toISOString(),
  activity: {source: "claude_stream", total: 8, entries: sample()},
  facts: {checks: [{argv: CHECK, exit: 0, secs: 200, entry: 8, shown: "check-ts.sh"}]}, ...extra,
});

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const nums = (b: any) => b.querySelectorAll(".act-stat").map((s: any) => [s.querySelector(".act-stat__n").textContent, s.querySelector(".act-stat__l").textContent]);

test("the large-number row replaces the counters line, with a caption under each number", () => {
  const b = activityBody(run(), false);
  expect(b.querySelector(".act-counts")).toBeNull();
  expect(nums(b)).toEqual([["2", "commands"],["0", "hook refusals"], ["1", "file read"], ["3", "files changed"], ["1", "agent note"], ["1", "failure"]]);
});

test("marks are coloured by kind and say their time and action on hover", () => {
  const b = activityBody(run(), false);
  const marks = b.querySelectorAll(".act-mark");
  expect(marks.map((m: any) => m.className.split(" ")[1])).toEqual(
    ["act-mark--command", "act-mark--read", "act-mark--note", "act-mark--edit", "act-mark--edit", "act-mark--edit", "act-mark--command", "act-mark--check"]);
  expect(marks[2].title).toBe("0:10 · Editing now.");
  expect(marks[3].title).toBe("0:11 · packages/web/a.mjs");
  expect(marks[7].title).toBe("5:00 · check-ts.sh");
  // 10 s of a 500 s Run.
  expect(marks[2].style.left).toBe("2.00%");
  expect(marks[6].className).toContain("act-mark--failed");
});

test("a long pause has its caption; the ticks run from 0:00 to the end", () => {
  const b = activityBody(run(), false);
  expect(b.querySelectorAll(".act-pause").map((p: any) => p.textContent)).toEqual(["bun · 5 min","check-ts.sh · 3 min"]);
  const ticks = b.querySelectorAll(".act-tick").map((t: any) => t.textContent);
  expect(ticks[0]).toBe("0:00");
  expect(ticks.length).toBeGreaterThan(3);
  expect(ticks.at(-1)).toBe("8:20");
});

test("pause captions keep the full tool title and the command program", () => {
  const entries = [e(0, "tool", "prod-code: code_exec"), e(240, "command", "bun test packages/web")];
  const b = activityBody(run({ended_at: new Date(at(480)).toISOString(), activity: {source: "claude_stream", total: 2, entries}, facts: {}}), false);
  const pauses = b.querySelectorAll(".act-pause");
  expect(pauses.map((p: any) => p.textContent)).toEqual(["prod-code: code_exec · 4 min", "bun · 4 min"]);
  expect(pauses[0].title).toBe("prod-code: code_exec · 4 min");
});

test("clicking a mark opens its step and finds the action; a flat list finds the row", () => {
  const b = activityBody(run(), false);
  dom.body.append(b);
  const step = b.querySelector('.act-step[data-key="n3"]') as any;
  let scrolled: any = null;
  (Element.prototype as any).scrollIntoView = function () { scrolled = this; };
  step.open = false;
  b.querySelector('.act-mark[data-key="m5"]').click();
  expect(step.open).toBe(true);
  expect(scrolled.dataset.key).toBe("e5");
  // The check's mark goes to its card.
  b.querySelector('.act-mark[data-key="m8"]').click();
  expect(scrolled.className).toContain("act-check");
  // In the Files list the row itself is found.
  b.querySelector('[data-filter="files"]').click();
  b.querySelector('.act-mark[data-key="m6"]').click();
  expect(scrolled.dataset.key).toBe("f6");
  // A command is not in that list: back to All, its step open.
  b.querySelector('.act-mark[data-key="m7"]').click();
  expect(b.querySelector('[data-filter="all"]').className).toContain("is-on");
  expect(scrolled.dataset.key).toBe("e7");
  delete (Element.prototype as any).scrollIntoView;
});

test("the filter bar shows counts; All keeps the steps, the others are flat lists with a time", () => {
  const b = activityBody(run(), false);
  const bar = b.querySelectorAll(".act-filter").map((f: any) => [f.dataset.filter, f.querySelector(".act-filter__n").textContent]);
  expect(bar).toEqual([["all", "8"], ["notes", "1"], ["commands", "2"], ["files", "4"], ["blocked", "0"]]);
  expect(b.querySelectorAll(".act-step").length).toBe(2);
  b.querySelector('[data-filter="files"]').click();
  expect(b.querySelector(".act-steps").hasAttribute("hidden")).toBe(true);
  // The Runner's check cards belong to All only.
  if (b.querySelector(".act-checks")) expect(b.querySelector(".act-checks").hasAttribute("hidden")).toBe(true);
  const rows = b.querySelectorAll(".act-flat .act-row");
  expect(rows.map((r: any) => r.querySelector(".act-at").textContent)).toEqual(["0:03", "0:11", "0:12", "0:13"]);
  b.querySelector('[data-filter="notes"]').click();
  expect(b.querySelector(".act-view .act-note--flat").textContent).toBe("Editing now.\nSecond line.");
  b.querySelector('[data-filter="blocked"]').click();
  expect(b.querySelector(".act-empty")).not.toBeNull();
  b.querySelector('[data-filter="all"]').click();
  expect(b.querySelectorAll(".act-step").length).toBe(2);
  expect(b.querySelector(".act-steps").hasAttribute("hidden")).toBe(false);
  if (b.querySelector(".act-checks")) expect(b.querySelector(".act-checks").hasAttribute("hidden")).toBe(false);
});

test("every act block that gets `hidden` has a rule that keeps hidden stronger than its display", async () => {
  const css = await Bun.file(new URL("../assets/work/activity.css", import.meta.url)).text();
  expect(css).toContain(".hm .act-steps[hidden] { display: none; }");
  expect(css).toContain(".hm .act-checks[hidden] { display: none; }");
});

test("a mark of a note opens the note's own step; opened steps survive a filter round trip and a refresh", () => {
  const b = activityBody(run(), false);
  dom.body.append(b);
  (Element.prototype as any).scrollIntoView = () => {};
  const step = b.querySelector('.act-step[data-key="n3"]') as any;
  step.open = false;
  b.querySelector('.act-mark[data-key="m3"]').click();
  expect(step.open).toBe(true);
  // Open by the person, then Files and back to All, then a refresh.
  const start = b.querySelector('.act-step[data-key="start"]') as any;
  start.setAttribute("open", "");
  noteToggle({target: start.querySelector("summary")});
  b.querySelector('[data-filter="files"]').click();
  b.querySelector('[data-filter="all"]').click();
  expect(b.querySelector('.act-step[data-key="start"]')).toBe(start);
  sync(b, activityBody(run(), false));
  expect(b.querySelector('.act-step[data-key="start"]')!.hasAttribute("open")).toBe(true);
  delete (Element.prototype as any).scrollIntoView;
});

test("a cut head: the timeline starts at the first kept entry and the page says so", () => {
  const b = activityBody(run({activity: {source: "claude_stream", total: 20, entries: sample()}}), false);
  expect(b.querySelector(".act-cut").textContent).toContain("The first 12 entries are not shown");
  expect(b.querySelector(".act-cut").textContent).toContain("The timeline starts at the first entry shown");
  expect(b.querySelectorAll(".act-mark")[0].title.startsWith("0:00 · ")).toBe(true);
  expect(b.querySelectorAll(".act-tick")[0].textContent).toBe("0:00");
});

test("the Files changed list is at the bottom and names each file once", () => {
  const b = activityBody(run(), false);
  const files = b.querySelector(".act-files");
  expect(b.children.at(-1)).toBe(files);
  expect(files.querySelectorAll("li").map((li: any) => li.textContent)).toEqual(["packages/web/a.mjs×2", "packages/web/b.mjs"]);
  expect(activityBody(run({activity: {source: "claude_stream", total: 1, entries: [e(1, "read", "a.ts")]}, facts: {}}), false).querySelector(".act-files")).toBeNull();
});

test("a live Run's timeline grows with each refresh; a refresh keeps open steps and the filter", () => {
  const entries = sample().slice(0, 6);
  const live = (list: any[]) => run({state: "running", ended_at: undefined, facts: {}, activity: {source: "claude_stream", total: list.length, entries: list}});
  const first = activityBody(live(entries), true, at(60));
  dom.body.append(first);
  expect(first.querySelectorAll(".act-tick").at(-1)!.textContent).toBe("now");
  expect(first.querySelectorAll(".act-mark").length).toBe(6);
  expect(first.querySelector(".act-time").className).toContain("act-time--live");
  // The person opens the first step, which is folded by default.
  const start = first.querySelector('.act-step[data-key="start"]') as any;
  start.setAttribute("open", "");
  noteToggle({target: start.querySelector("summary")});
  // run() builds a sample too, which restarts the entry numbers: number these by hand.
  const more = [...entries, {...e(40, "edit", "packages/web/c.mjs"), n: 20}];
  sync(first, activityBody(live(more), true, at(90)));
  expect(first.querySelectorAll(".act-mark").length).toBe(7);
  expect(first.querySelector('.act-step[data-key="start"]')!.hasAttribute("open")).toBe(true);
  // The person chooses Files: the next refresh keeps it.
  first.querySelector('[data-filter="files"]').click();
  const again = [...more, {...e(50, "read", "packages/web/d.mjs"), n: 21}];
  sync(first, activityBody(live(again), true, at(120)));
  expect(first.querySelectorAll(".act-mark").length).toBe(8);
  expect(first.querySelector('[data-filter="files"]').className).toContain("is-on");
  expect(first.querySelectorAll(".act-flat .act-row").map((r: any) => r.querySelector(".act-at").textContent)).toEqual(["0:03", "0:11", "0:12", "0:13", "0:40", "0:50"]);
});

const withSettings = () => {
  const r = run();
  r.activity.entries = [e(0, "other", "model set to sonnet", ""), e(0, "other", "effort set to medium", ""), ...sample()];
  return r;
};

test("the settings line is a small caption at the right end of the row of numbers", () => {
  const b = activityBody(withSettings(), false);
  const set = b.querySelectorAll(".act-set");
  expect(set.length).toBe(1);
  expect(set[0].textContent).toBe("model sonnet · effort medium");
  const row = b.querySelector(".act-stats");
  expect(row.querySelectorAll(".act-set").length).toBe(1);
  expect(row.children.at(-1)).toBe(set[0]);
});

test("no settings line is drawn when the Run has no settings", () => {
  const b = activityBody(run(), false);
  expect(b.querySelectorAll(".act-set").length).toBe(0);
});
