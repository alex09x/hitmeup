/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A check card: the last line of its output under the heading, its exit code
// only when it did not pass, its output open only when it failed.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom";

const {check, summaryLine} = await import("../assets/work/activity-rows.mjs");
const {activityBody} = await import("../assets/work/activity-view.mjs");

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const T0 = Date.parse("2026-12-06T10:00:00Z");
const ARGV = ["/usr/bin/env", "HOME=/Users/x", "/Users/x/demo/some-check.sh"];

const row = (extra: object = {}) => ({
  n: -1, at: T0, kind: "check", title: "x", place: "", text: ARGV.join(" "), blocked: "",
  failed: false, running: false, output: "", passed: true, shown: ARGV.join(" "), secs: 4, ...extra,
});
const card = (extra: object = {}) => check(row(extra), 0, T0);
const summary = (c: any) => c.querySelector(".act-check__summary")?.textContent ?? null;
const exit = (c: any) => c.querySelector(".act-check__exit")?.textContent ?? null;

test("the summary is the last non-empty line, whatever the output says", () => {
  expect(summaryLine("a\nb\n\n  \n")).toBe("b");
  expect(summaryLine("only")).toBe("only");
  expect(summaryLine("\n \n")).toBe("");
  expect(summaryLine(undefined)).toBe("");
  const c = card({output: "first\n  Checked 12 files. No errors.  \n\n", passed: true});
  expect(summary(c)).toBe("Checked 12 files. No errors.");
  // Under the heading, and not inside the output that is folded.
  const box = c.querySelector(".console")!;
  expect((box as any).open).toBe(false);
  expect(box.querySelector(".act-check__summary")).toBeNull();
});

test("output of arbitrary text works the same way", () => {
  expect(summary(card({output: "x = 1\n{\"a\":[1,2]}", passed: false, failed: true, exit: 3}))).toBe("{\"a\":[1,2]}");
});

test("empty or blank output gives no summary", () => {
  for (const output of ["", "\n\n", "  \n \t \n"]) {
    expect(summary(card({output}))).toBeNull();
  }
});

test("a failed check has its output open, a passed one closed", () => {
  const out = "l1\nl2\nl3\nl4\nl5\nl6";
  const failed = card({output: out, passed: false, failed: true, exit: 1});
  const passed = card({output: out, passed: true});
  expect((failed.querySelector(".console") as any).open).toBe(true);
  expect((passed.querySelector(".console") as any).open).toBe(false);
});

test("the exit code shows only when the check did not pass", () => {
  expect(exit(card({passed: true, exit: 0}))).toBeNull();
  expect(exit(card({passed: false, failed: true, exit: 1}))).toBe("exit 1");
  expect(exit(card({passed: false, failed: true, exit: 137}))).toBe("exit 137");
  expect(exit(card({passed: false, failed: true, exit: null}))).toBe("no exit status");
  expect(exit(card({passed: false, failed: true}))).toBe("no exit status");
});

test("entry, shown and argv are not drawn as text; the full command is the title", () => {
  const c = card({passed: false, failed: true, exit: 2, shown: "/usr/bin/env HOME=/Users/x /Users/x/demo/some-check.sh"});
  const text = c.textContent;
  expect(text).not.toContain("HOME=");
  expect(text).not.toContain("/usr/bin/env");
  expect(text).not.toMatch(/entry|shown|argv/);
  expect((c as any).title).toBe("/usr/bin/env HOME=/Users/x /Users/x/demo/some-check.sh");
  expect(text).toContain("some-check.sh");
});

const run = (checks: object[], entries: object[] = []) => ({
  created_at: new Date(T0).toISOString(), ended_at: new Date(T0 + 500_000).toISOString(),
  activity: {source: "claude_stream", total: entries.length, entries},
  facts: {checks},
});

test("on the Run page a check from the facts alone shows summary and exit code", () => {
  const body = activityBody(run([
    {argv: ARGV, exit: 1, secs: 3, tail: "lint error\nFound 1 error.\n\n"},
    {argv: ["/bin/other"], exit: 0, secs: 1, tail: "all good\nDone.\n"},
    {argv: ["/bin/quiet"], exit: 0, secs: 1, tail: "  \n"},
    {argv: ["/bin/killed"], exit: null, secs: 9, tail: "timed out"},
  ], [{n: 1, at: T0 + 1000, kind: "note", title: "Start", state: "done"}]), false);
  const cards = body.querySelectorAll(".act-check");
  expect(cards).toHaveLength(4);
  expect(cards.map(summary)).toEqual(["Found 1 error.", "Done.", null, "timed out"]);
  expect(cards.map(exit)).toEqual(["exit 1", null, null, "no exit status"]);
  expect(cards.map(c => (c.querySelector(".console") as any)?.open ?? null)).toEqual([true, false, false, true]);
  expect(cards[0]!.textContent).not.toMatch(/argv|shown|entry/);
});

test("on the Run page a check with an entry shows its summary too", () => {
  const entries = [{n: 1, at: T0 + 1000, kind: "command", title: ARGV.join(" "), state: "done", output: "step\nResult line\n"}];
  const body = activityBody(run([{argv: ARGV, exit: 2, secs: 2, entry: 1}], entries), false);
  const c = body.querySelector(".act-check")!;
  expect(summary(c)).toBe("Result line");
  expect(exit(c)).toBe("exit 2");
});
