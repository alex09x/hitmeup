/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A verdict note in the review Run's feed: shown in words, its JSON folded.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom";

const {activityBody} = await import("../assets/work/activity-view.mjs");
const {parseVerdict, verdictNode} = await import("../assets/work/verdict-note.mjs");

const T0 = Date.parse("2026-12-06T10:00:00Z");
let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const VERDICT = {
  criteria: [{id: "c1", outcome: "met"}, {id: "c2", outcome: "not_met", reason: "No heading."}, {id: "c3", outcome: "cannot_check", reason: "No patch."}],
  findings: [{path: "a/b.ts", line: 7, text: "Fix it."}],
};
const GOOD = JSON.stringify({criteria: [1, 2, 3, 4, 5, 6].map((i) => ({id: `c${i}`, outcome: "met"})), findings: []});
const feed = (note: string) => activityBody({
  created_at: new Date(T0).toISOString(), ended_at: new Date(T0 + 100000).toISOString(),
  activity: {source: "claude_stream", total: 1, entries: [{n: 1, at: T0 + 1000, kind: "message", title: "x", state: "", output: note}]},
  facts: {checks: []},
}, false);

test("all criteria met: one line in words, the JSON folded", () => {
  const node = verdictNode(GOOD)!;
  expect(node.querySelector(".act-verdict__head")!.textContent).toBe("Verdict: 6 of 6 criteria met, no findings");
  const json = node.querySelector("details")!;
  expect(json.open).toBeFalsy();
  expect(json.querySelector("pre")!.textContent).toBe(GOOD);
  expect(feed(GOOD).querySelector(".act-verdict__head")!.textContent).toBe("Verdict: 6 of 6 criteria met, no findings");
});

test("open criteria and findings are listed", () => {
  const node = verdictNode(JSON.stringify(VERDICT))!;
  expect(node.querySelector(".act-verdict__head")!.textContent).toBe("Verdict: 1 of 3 criteria met");
  const text = node.textContent;
  expect(text).toContain("c2: not met — No heading.");
  expect(text).toContain("c3: cannot check — No patch.");
  expect(text).toContain("a/b.ts:7 — Fix it.");
});

test("the three forms are recognised; plain notes and JSON without criteria are not verdicts", () => {
  const j = JSON.stringify(VERDICT);
  expect(parseVerdict(j)).not.toBeNull();
  expect(parseVerdict(`Done.\n\`\`\`json\n${j}\n\`\`\`\nBye`)).not.toBeNull();
  expect(parseVerdict(`My verdict: ${j} thanks`)).not.toBeNull();
  expect(parseVerdict("Just a note.")).toBeNull();
  expect(parseVerdict('{"findings":[]}')).toBeNull();
  expect(verdictNode("Just a note.")).toBeNull();
  const body = feed("Just a note.");
  expect(body.querySelector(".act-verdict")).toBeNull();
  expect(body.querySelector(".act-note")!.textContent).toBe("Just a note.");
});

test("malformed input does not throw", () => {
  const bad = ['{"criteria":[null,5,{"id":3,"outcome":{}}],"findings":[1,{"path":[],"line":{}}]}', '{"criteria":"x"}', "{", '{"criteria":[]}'];
  for (const b of bad) expect(() => verdictNode(b)).not.toThrow();
  expect(verdictNode('{"criteria":"x"}')).toBeNull();
  for (const b of bad.slice(0, 3)) expect(verdictNode(b)).toBeNull();
  const wrong = [
    '{"criteria":[null,5]}',
    '{"criteria":[{"id":"c1","outcome":"maybe"}]}',
    '{"criteria":[{"id":"c1","outcome":"met","reason":3}]}',
    '{"criteria":[{"id":"c1","outcome":"met"}],"findings":[{"path":"a"}]}',
    '{"criteria":[{"id":"c1","outcome":"met"}],"findings":"x"}',
    '{"criteria":[{"id":"c1","outcome":"not_met"}]}',
    '{"criteria":[{"id":"c1","outcome":"met"}],"findings":null}',
    '{"criteria":[{"id":"c1","outcome":"not_met","reason":null}]}',
    '{"criteria":[{"id":"c1","outcome":"met"}],"findings":[{"path":"a","text":"t"}]}',
    '{"criteria":[{"id":"c1","outcome":"met"}],"findings":[{"path":"a","line":null,"text":"t"}]}',
  ];
  for (const w of wrong) {
    expect(verdictNode(w)).toBeNull();
    const body = feed(w);
    expect(body.querySelector(".act-verdict")).toBeNull();
    expect(body.querySelector(".act-note")!.textContent).toBe(w);
  }
});

test("the Runner's schema: missing findings and a null reason of cannot_check are fine", () => {
  const missing = '{"criteria":[{"id":"c1","outcome":"met"}]}';
  expect(verdictNode(missing)!.querySelector(".act-verdict__head")!.textContent).toBe("Verdict: 1 of 1 criteria met, no findings");
  const cc = '{"criteria":[{"id":"c1","outcome":"cannot_check","reason":null}],"findings":[]}';
  const node = verdictNode(cc)!;
  expect(node.querySelector(".act-verdict__head")!.textContent).toBe("Verdict: 0 of 1 criteria met");
  expect(node.textContent).toContain("c1: cannot check");
});

test("the Runner's schema: null findings and a not_met without reason stay plain notes", () => {
  for (const w of ['{"criteria":[{"id":"c1","outcome":"met"}],"findings":null}', '{"criteria":[{"id":"c1","outcome":"not_met","reason":null}],"findings":[]}']) {
    expect(verdictNode(w)).toBeNull();
    expect(feed(w).querySelector(".act-note")!.textContent).toBe(w);
  }
});
