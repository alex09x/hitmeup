/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The lead part of the Ticket card: rounds used, each decision with its kind
// and reason, the open question with its recommended option and the answer
// through the answer route; the waiting reason on the board and the Waiting page.
import "./public-modules.ts";
import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom.ts";
// @ts-expect-error plain browser module
import {leadPanel, leadDecisions, leadFacts, LEAD_WAIT} from "../assets/work/lead-panel.mjs";
// @ts-expect-error plain browser module
import {stateText} from "../assets/work/board.mjs";
// @ts-expect-error plain browser module
import {drawDetail} from "../assets/work/detail.mjs";

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());
const tick = () => new Promise(r => setTimeout(r, 0));

const entry = (op: string, note: string, at = 1) => ({op, by: "lead-a", note, at, from: "review", to: "review"});
const KINDS: Array<[string, string]> = [
  ["lead_rewrite", "Rewrite"], ["lead_split", "Split"], ["lead_replan", "Replan"], ["lead_close", "Close"],
  ["lead_accept", "Accept"], ["lead_ask", "Ask"], ["lead_failed", "Failed"], ["lead_expired", "Expired"],
];
const question = {question: "Which way?", options: ["Keep it", "Split it", "Drop it"], recommended: 2, asked_at: 5};
const ticket = (extra: any = {}) => ({id: "t1", n: 1, name: "site#1", title: "T", state: "review", rev: 7, may_post: true,
  waits: null, log: [], lead: {rounds_used: 1, rounds_max: 2, latest: null, question: null}, ...extra});
const ctx = (calls: any[] = []) => ({signal: new AbortController().signal, refresh: async () => { calls.push("refresh"); },
  api: async (path: string, o: any) => { calls.push({path, ...o}); return {}; }});

for (const [op, kind] of KINDS) {
  test(`the card shows a ${kind} decision with its reason`, () => {
    const panel = leadPanel(ctx(), ticket({log: [entry(op, "because " + kind)]}), "/t")!;
    dom.body.append(panel);
    const row = panel.querySelectorAll("li")[0];
    expect(row.textContent).toContain(kind);
    expect(row.textContent).toContain("because " + kind);
    expect(panel.textContent).toContain("Lead rounds · 1 of 2");
  });
}

test("a Ticket the lead never touched has no lead part", () => {
  expect(leadPanel(ctx(), ticket({lead: {rounds_used: 0, rounds_max: 2, latest: null, question: null}}), "/t")).toBeNull();
  expect(leadPanel(ctx(), {id: "t"}, "/t")).toBeNull();
  expect(leadDecisions([{op: "move", note: "x"}])).toEqual([]);
});

test("the question lists its options and marks the recommended one", () => {
  const panel = leadPanel(ctx(), ticket({lead: {rounds_used: 1, rounds_max: 2, latest: null, question}}), "/t")!;
  dom.body.append(panel);
  const labels = panel.querySelectorAll("label").map((l: any) => l.textContent);
  expect(labels[0]).toBe("Keep it");
  expect(labels[1]).toBe("Split it · recommended");
  expect(labels[2]).toBe("Drop it");
  expect(panel.textContent).toContain("Which way?");
  expect(panel.querySelectorAll("input").map((i: any) => i.checked)).toEqual([false, true, false]);
});

test("the answer goes through the answer route with the chosen option and the words", async () => {
  const calls: any[] = [];
  const panel = leadPanel(ctx(calls), ticket({lead: {rounds_used: 1, rounds_max: 2, latest: null, question}}), "/p/requests/site/tickets/1")!;
  dom.body.append(panel);
  const picks = panel.querySelectorAll("input");
  picks[2].checked = true; picks[2].onchange();
  panel.querySelector("textarea")!.value = " drop, it is stale ";
  panel.querySelector("form")!.dispatch("submit");
  await tick();
  expect(calls[0]).toMatchObject({path: "/p/requests/site/tickets/1/lead/answer", method: "POST",
    body: {option: 3, text: "drop, it is stale", if_rev: 7}});
  expect(calls[1]).toBe("refresh");
});

test("without words the recommended option is sent alone; a reader has no control", async () => {
  const calls: any[] = [];
  const lead = {rounds_used: 1, rounds_max: 2, latest: null, question};
  const panel = leadPanel(ctx(calls), ticket({lead}), "/t")!;
  dom.body.append(panel);
  panel.querySelector("form")!.dispatch("submit");
  await tick();
  expect(calls[0].body).toEqual({option: 2, if_rev: 7});
  const reader = leadPanel(ctx(), ticket({lead, may_post: false}), "/t")!;
  expect(reader.querySelector("textarea")).toBeNull();
  expect(reader.querySelector("button")).toBeNull();
  expect(reader.textContent).toContain("Split it · recommended");
});

test("the person's answer is shown with the question it answers", () => {
  const log = [entry("lead_ask", "unsure"), entry("lead_answer", "Option 2: Split it. go")];
  const panel = leadPanel(ctx(), ticket({log}), "/t")!;
  expect(panel.querySelectorAll("li")[0].textContent).toContain("Answer: Option 2: Split it. go");
});

test("a Ticket waiting for the lead says so on the board, the card and the Waiting page", () => {
  expect(stateText({state: "review", waits: "lead", blocked_by: []})).toBe("Waits for the lead");
  expect(stateText({state: "review", waits: "person", blocked_by: []})).toBe("Waits for a person");
  const panel = leadPanel(ctx(), ticket({waits: "lead", lead: {rounds_used: 0, rounds_max: 2, latest: null, question: null}}), "/t")!;
  expect(panel.textContent).toContain(LEAD_WAIT);
  expect(LEAD_WAIT).not.toBe("Waits for a person");
  const facts = leadFacts({waits: "lead", lead: {question}});
  const text = facts.map((n: any) => n.textContent).join("|");
  expect(text).toContain(LEAD_WAIT);
  expect(text).toContain("The lead asks: Which way?");
  expect(text).toContain("Split it · recommended");
  expect(leadFacts({waits: "person"})).toEqual([]);
});

test("the Ticket page draws the lead part and the waiting chip", async () => {
  const obj = ticket({code: "site", waits: "lead", comments: [], thread: [], runs: [], ask_projects: [], actions: {},
    log: [entry("lead_replan", "the plan was wrong")]});
  const c: any = {project: "site", request: "site", ticket: "1", scope: "/projects/site", role: null, ...ctx(),
    link: () => "#", api: async () => obj};
  const root = await drawDetail(c);
  dom.body.append(root);
  expect(root.textContent).toContain(LEAD_WAIT);
  expect(root.textContent).toContain("Lead rounds · 1 of 2");
  expect(root.textContent).toContain("the plan was wrong");
});
