/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The cross-project ask on the pages: the form, the wait badge, the origin
// and the shared thread.
import "./public-modules.ts";
import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom.ts";
// @ts-expect-error plain browser module
import {askForm, askPanel, originPanel, threadPanel, waitBadge} from "../assets/work/ask-panel.mjs";
// @ts-expect-error plain browser module
import {stateText} from "../assets/work/board.mjs";

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());
const tick = () => new Promise(r => setTimeout(r, 0));

const ask = (extra: any = {}) => ({id: "A1", project: "docs", waits_for: "docs/api", state: "building", open: true,
  outcome: null, commits: [], note: null, ...extra});
const ticket = (extra: any = {}) => ({state: "ready", rev: 4, may_post: true, ask: null, ask_projects: ["docs", "ops"],
  actions: {ask: true, withdraw_ask: false}, ...extra});
const ctx = (calls: any[] = []) => ({signal: new AbortController().signal, refresh: async () => { calls.push("refresh"); },
  api: async (path: string, o: any) => { calls.push({path, ...o}); return {}; }});

test("the Ask form lists only the linked projects and sends the ask", async () => {
  const calls: any[] = [];
  const panel = askForm(ctx(calls), ticket(), "/p/requests/site/tickets/1")!;
  dom.body.append(panel);
  const select = panel.querySelector("select")!;
  expect(select.options.map((o: any) => o.value)).toEqual(["docs", "ops"]);
  const [title, text] = [panel.querySelector("input")!, panel.querySelector("textarea")!];
  title.value = "Need the API"; text.value = "Please document it.";
  panel.querySelector("form")!.dispatch("submit");
  await tick();
  expect(calls[0].path).toBe("/p/requests/site/tickets/1/ask");
  expect(calls[0].method).toBe("POST");
  expect(calls[0].body).toMatchObject({project: "docs", title: "Need the API", text: "Please document it.", if_rev: 4});
  expect(typeof calls[0].body.idempotency_key).toBe("string");
  expect(calls[1]).toBe("refresh");
});

test("the Ask form is hidden for Running or Done Tickets, without edit rights, an open ask or links", () => {
  const hidden = [
    ticket({state: "running", actions: {ask: false}}),
    ticket({state: "done", actions: {ask: false}}),
    ticket({state: "queue", actions: {ask: false}}),
    ticket({state: "review", actions: {ask: false}}),
    ticket({may_post: false, actions: {ask: false}}),
    ticket({ask: ask(), actions: {ask: false, withdraw_ask: true}}),
    ticket({ask_projects: []}),
  ];
  for (const t of hidden) expect(askForm(ctx(), t, "/x")).toBeNull();
  expect(askPanel(ctx(), hidden[0], "/x")).toBeNull();
});

test("an open ask shows waits for B/code with B's state, on the page and the board", () => {
  expect(waitBadge(ask())).toBe("waits for docs/api · building");
  expect(waitBadge(ask({state: null}))).toBe("waits for docs/api");
  expect(waitBadge(ask({open: false, outcome: "done"}))).toBeNull();
  expect(waitBadge(null)).toBeNull();
  const panel = askPanel(ctx(), ticket({ask: ask(), actions: {ask: false, withdraw_ask: true}}), "/x")!;
  expect(panel.textContent).toContain("waits for docs/api · building");
  expect(stateText({state: "backlog", ask: ask(), wait_reason: "Waits for docs/api (building).", blocked_by: []}))
    .toBe("waits for docs/api · building");
  expect(stateText({state: "ready", ask: ask({open: false, outcome: "done"}), blocked_by: []})).toBe("Waits for a Runner");
});

test("an ended ask shows its outcome and the landed commits", () => {
  const done = ask({open: false, outcome: "done", commits: [{title: "Docs", sha: "abc1234"}]});
  const text = askPanel(ctx(), ticket({ask: done, actions: {ask: true}}), "/x")!.textContent;
  expect(text).toContain("docs · done");
  expect(text).toContain("Docs · abc1234");
  expect(text).toContain("Ask another project");
});

test("the Request page shows where it came from", () => {
  expect(originPanel(null)).toBeNull();
  const text = originPanel({ask: "A1", project: "site", ticket: {name: "site#3", title: "Needs docs"}, asked_by: "Ann", answer_lost: false})!.textContent;
  expect(text).toContain("from project site, site#3 · Needs docs");
  expect(text).toContain("asked by Ann");
  const lost = originPanel({ask: "A1", project: "site", ticket: {name: "site#3", title: "T"}, asked_by: "Ann", answer_lost: true})!;
  expect(lost.textContent).toContain("nowhere to go");
});

const messages = [
  {message: "m1", author: {name: "Ann", project: "site"}, body: "Please start", pos: 1},
  {message: "m2", author: {name: "Bo", project: "docs"}, body: "On it", pos: 2},
  {message: "m3", author: {name: "Ann", project: "site"}, body: "Thanks", pos: null},
];

test("the thread lists messages in order with author and project, and posts for writers", async () => {
  const calls: any[] = [];
  const panel = threadPanel(ctx(calls), "/p/requests/docs/thread", messages, true);
  dom.body.append(panel);
  const rows = panel.querySelectorAll("li").map((li: any) => li.textContent);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("Ann · site");
  expect(rows[0]).toContain("Please start");
  expect(rows[1]).toContain("Bo · docs");
  expect(rows[2]).toContain("pending");
  panel.querySelector("textarea")!.value = " Hello ";
  panel.querySelector("form")!.dispatch("submit");
  await tick();
  expect(calls[0]).toMatchObject({path: "/p/requests/docs/thread", method: "POST", body: {body: "Hello"}});
  expect(calls[1]).toBe("refresh");
});

test("both pages draw the same messages in the same order; no post field without write access", () => {
  const a = threadPanel(ctx(), "/a", messages, false);
  const b = threadPanel(ctx(), "/b", messages, true);
  const rows = (p: any) => p.querySelectorAll("li").map((li: any) => li.textContent);
  expect(rows(a)).toEqual(rows(b));
  expect(a.querySelector("textarea")).toBeNull();
  expect(b.querySelector("textarea")).not.toBeNull();
  expect(threadPanel(ctx(), "/a", [], false).textContent).toContain("No messages yet.");
});
