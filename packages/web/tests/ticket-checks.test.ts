/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Ticket page: the Runner's checks are cards, in the Runs section and in
// the Candidate section, and never the raw facts.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {Element, installDom} from "./fake-dom";

const {evidence, runView} = await import("../assets/work/detail.mjs");

let dom: ReturnType<typeof installDom>;
const savedNode = (globalThis as any).Node;
beforeEach(() => { dom = installDom(); (globalThis as any).Node = Element; });
afterEach(() => { dom.restore(); (globalThis as any).Node = savedNode; });

const T0 = Date.parse("2026-12-06T10:00:00Z");
const PASS = ["/usr/bin/env", "HOME=/Users/x", "/Users/x/demo/pass-check.sh"];
const FAIL = ["/usr/bin/env", "HOME=/Users/x", "/Users/x/demo/fail-check.sh"];
const OUT = "l1\nl2\nl3\nl4\nl5\nl6\nboom: broken thing";
const checks = [
  {argv: PASS, exit: 0, secs: 3, tail: "ok\nAll good", shown: PASS.join(" ")},
  {argv: FAIL, exit: 1, secs: 5, tail: OUT, shown: FAIL.join(" ")},
];

const run = (extra: object = {}) => ({
  id: "r1", purpose: "build", by: "b", state: "done", created_at: "2026-12-06T10:00:00Z",
  ended_at: "2026-12-06T10:01:00Z", facts: {checks}, ...extra,
});
const comments = {field: (_k: string, text: string) => document.createElement("div") && Object.assign(document.createElement("div"), {textContent: text})};
const cards = (n: any) => n.querySelectorAll(".act-check");
const open = (c: any) => (c.querySelector(".console") as any).open;

test("a Run's facts are not drawn as JSON", () => {
  const text = runView(run()).textContent;
  for (const raw of ['"argv"', '"tail"', '"shown"', '"entry"', "{", "["]) expect(text).not.toContain(raw);
  expect(runView(run()).querySelector(".work-text")).toBeNull();
});

test("each check of a Run is a card; a failed one is open, a passed one closed", () => {
  const found = cards(runView(run()));
  expect(found.length).toBe(2);
  const [pass, fail] = found;
  expect(pass.querySelector(".act-check__head")!.textContent).toContain("Check passed");
  expect(pass.querySelector(".act-check__head")!.textContent).toContain("3 s");
  expect(pass.textContent).toContain("pass-check.sh");
  expect(pass.title).toBe(PASS.join(" "));
  expect(pass.querySelector(".act-check__summary")!.textContent).toBe("All good");
  expect(fail.querySelector(".act-check__head")!.textContent).toContain("Check failed");
  expect(fail.querySelector(".act-check__summary")!.textContent).toBe("boom: broken thing");
  expect(fail.querySelector(".act-check__exit")!.textContent).toBe("exit 1");
  expect(open(fail)).toBe(true);
  expect(open(pass)).toBe(false);
});

test("a check is not drawn twice when the Run also has activity", () => {
  const entries = [
    {n: 1, at: T0 + 1000, kind: "message", title: "I will build it", output: "I will build it"},
    {n: 2, at: T0 + 2000, kind: "command", title: "ls", state: "done", output: "a"},
    {n: 3, at: T0 + 50000, kind: "command", title: PASS.join(" "), state: "done", output: "ok\nAll good"},
    {n: 4, at: T0 + 55000, kind: "command", title: FAIL.join(" "), state: "failed", output: OUT},
  ];
  const withEntries = checks.map((c, i) => ({...c, entry: i + 3}));
  const found = cards(runView(run({facts: {checks: withEntries}, activity: {entries, total: entries.length}})));
  expect(found.length).toBe(2);
});

test("the Candidate's Checks are the same cards, with no one-line list", () => {
  const node = evidence({head_sha: "a".repeat(40), base_sha: "b".repeat(40), facts: {checks}}, comments);
  const found = cards(node);
  expect(found.length).toBe(2);
  expect(found[0].querySelector(".act-check__head")!.textContent).toContain("Check passed");
  expect(open(found[1])).toBe(true);
  expect(open(found[0])).toBe(false);
  expect(node.textContent).not.toMatch(/Passed|Exit 1| · Exit/);
  expect(node.querySelector(".list")).toBeNull();
});

test("the Candidate's Changes show short commit IDs", () => {
  const node = evidence({head_sha: "a".repeat(40), base_sha: "b".repeat(40)}, comments);
  const rows = node.querySelectorAll(".facts div");
  const changes = Array.from(rows).find((row: any) => row.querySelector("dt")?.textContent === "Changes") as any;
  expect(changes.querySelector("dd").textContent).toBe("git diff bbbbbbb aaaaaaa");
  expect(changes.textContent).not.toContain("[object HTMLElement]");
});

test("a skipped check with no output renders as a card", () => {
  const node = evidence({facts: {checks: [{argv: PASS, skipped: true}]}}, comments);
  const found = cards(node);
  expect(found.length).toBe(1);
  expect(found[0].querySelector(".act-check__head")!.textContent).toContain("Check skipped");
});

test("with no checks the empty message stays", () => {
  expect(evidence({facts: {checks: []}}, comments).textContent).toContain("No check results were reported.");
  expect(evidence({}, comments).textContent).toContain("No check results were reported.");
  expect(cards(evidence({}, comments)).length).toBe(0);
});
