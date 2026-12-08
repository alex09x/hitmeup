/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The 'For you' list with a conversation that stopped at the round limit: the
// item is listed, selecting it shows the thread, both positions and the decision.
import "./public-modules.ts";
import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom.ts";
// @ts-expect-error plain browser module
import {drawWaiting} from "../assets/work/waiting.mjs";
// @ts-expect-error plain browser module
import {link} from "../assets/work/data.mjs";

let dom: ReturnType<typeof installDom>;
const hadHistory = "history" in globalThis;
beforeEach(() => {
  dom = installDom();
  if (!hadHistory) (globalThis as any).history = {state: null, replaceState() {}};
});
afterEach(() => {
  dom.restore();
  if (!hadHistory) delete (globalThis as any).history;
});
const tick = () => new Promise(r => setTimeout(r, 0));

const stop = (extra: any = {}) => ({
  rounds: 3, rounds_max: 3, side: "asking", ask: "K4", asking_project: "site", asked_project: "docs",
  thread: [{author: {name: "Bo", project: "docs"}, body: "Which API version?"},
    {author: {name: "Ann", project: "site"}, body: "Reply 3."}],
  positions: {asked: {project: "docs", text: "Answer 3.", question: ""}, asking: {project: "site", text: "Reply 3."}},
  decide: ["accept", "work"], ...extra,
});

async function listed(item: any, calls: any[] = []) {
  const ctx = {project: "site", scope: "/projects/site", waits: [], link, signal: new AbortController().signal,
    refresh: async () => { calls.push("refresh"); },
    api: async (path: string, o: any) => { calls.push({path, ...o}); return {}; }};
  const store = {projects: [{name: "site"}], values: new Map([["site", [item]]]), errors: new Map(), listen: () => {}};
  const root = drawWaiting(ctx, store);
  dom.body.append(root);
  await tick();
  return root;
}

const item = (s: any) => ({kind: "ticket", name: "site#1", title: "Needs docs", why: "Stopped after 3 rounds", stop: s});

test("a stopped conversation is listed with the thread, both positions and both decisions", async () => {
  const calls: any[] = [];
  const root = await listed(item(stop()), calls);
  expect(root.querySelectorAll(".yrow")).toHaveLength(1);
  const text = root.textContent;
  expect(text).toContain("Stopped after 3 of 3 rounds");
  expect(text).toContain("Which API version?");
  expect(text).toContain("docs proposes");
  expect(text).toContain("Answer 3.");
  expect(text).toContain("site proposes");
  const names = root.querySelectorAll("button").map((b: any) => b.textContent);
  expect(names).toContain("Accept the answer");
  expect(names).toContain("Order the work");
  root.querySelectorAll("button").find((b: any) => b.textContent === "Accept the answer").click();
  await tick();
  expect(calls[0]).toMatchObject({path: "/projects/site/requests/site/tickets/1/ask/decide", method: "POST", body: {decision: "accept"}});
});

test("when B only asked, its question is shown apart and there is nothing to accept", async () => {
  const s = stop({
    positions: {asked: {project: "docs", text: "", question: "Which API version?"}, asking: {project: "site", text: "Reply 3."}},
    decide: ["work"],
  });
  const root = await listed(item(s));
  const text = root.textContent;
  expect(text).toContain("docs has no answer");
  expect(text).toContain("Last question: Which API version?");
  const names = root.querySelectorAll("button").map((b: any) => b.textContent);
  expect(names).not.toContain("Accept the answer");
  expect(names).toContain("Order the work");
});

test("the asked project sees the same item and cannot decide", async () => {
  const root = await listed({...item(stop({side: "asked", decide: []})), kind: "request", name: "docs-req"});
  expect(root.textContent).toContain("Answer 3.");
  expect(root.textContent).toContain("The asking project decides");
  expect(root.querySelectorAll("button").map((b: any) => b.textContent)).not.toContain("Order the work");
});
