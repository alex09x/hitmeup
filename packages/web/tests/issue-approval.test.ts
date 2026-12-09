/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Requests made from GitHub issues on the web: the issue link and author on
// the card, and 'For you' with Approve and Reject for an external author.
import "./public-modules.ts";
import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom.ts";
// @ts-expect-error plain browser module
import {drawWaiting} from "../assets/work/waiting.mjs";
// @ts-expect-error plain browser module
import {link} from "../assets/work/data.mjs";
// @ts-expect-error plain browser module
import {issueInfo} from "../assets/work/issue-approval.mjs";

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

const pending = (extra: any = {}) => ({kind: "request", name: "site-4", title: "Crash on start",
  why: "External author, waits for approval.", external: true, issue_author: "stranger",
  issue_url: "https://github.com/acme/web/issues/12", issue_number: 12, rev: 3, may_decide: true, ...extra});

async function listed(item: any) {
  const calls: any[] = [], refreshed: string[][] = [];
  const ctx = {project: "site", scope: "/projects/site", waits: [], link, signal: new AbortController().signal,
    api: async (path: string, o: any) => { calls.push({path, ...o}); return {}; }};
  const store = {projects: [{name: "site"}], values: new Map([["site", [item]]]), errors: new Map(),
    listen: () => {}, refresh: (ids: string[]) => { refreshed.push(ids); }};
  const root = drawWaiting(ctx, store);
  dom.body.append(root);
  await tick();
  return {root, calls, refreshed};
}
const names = (root: any) => root.querySelectorAll("button").map((b: any) => b.textContent);
const press = (root: any, text: string) => root.querySelectorAll("button").find((b: any) => b.textContent === text).click();

test("a pending external Request is listed with its mark, author and both buttons", async () => {
  const {root} = await listed(pending());
  expect(root.querySelectorAll(".yrow")).toHaveLength(1);
  expect(root.textContent).toContain("External author, waits for approval");
  expect(root.textContent).toContain("Issue by stranger");
  expect(root.querySelector("a[href='https://github.com/acme/web/issues/12']")).not.toBeNull();
  expect(names(root)).toContain("Approve");
  expect(names(root)).toContain("Reject");
});

test("Approve and Reject call their routes with the revision and refresh the list", async () => {
  const a = await listed(pending());
  press(a.root, "Approve");
  await tick();
  expect(a.calls[0]).toMatchObject({path: "/projects/site/requests/site-4/approve", method: "POST", body: {if_rev: 3}});
  expect(a.refreshed).toEqual([["site"]]);
  dom.body.replaceChildren();
  const r = await listed(pending());
  press(r.root, "Reject");
  await tick();
  expect(r.calls[0]).toMatchObject({path: "/projects/site/requests/site-4/reject", method: "POST", body: {if_rev: 3}});
  expect(r.refreshed).toEqual([["site"]]);
});

test("after a revision conflict the refreshed list sends the new revision", async () => {
  const calls: any[] = [];
  let paint: any;
  const values = new Map([["site", [pending()]]]);
  const ctx = {project: "site", scope: "/projects/site", waits: [], link, signal: new AbortController().signal,
    api: async (path: string, o: any) => {
      calls.push({path, ...o});
      if (calls.length === 1) throw Object.assign(new Error("revision conflict"), {status: 409});
      return {};
    }};
  const store = {projects: [{name: "site"}], values, errors: new Map(),
    listen: (f: any) => { paint = f; },
    refresh: (_ids: string[]) => { values.set("site", [pending({rev: 4})]); paint("site"); }};
  const root = drawWaiting(ctx, store);
  dom.body.append(root);
  await tick();
  press(root, "Approve");
  await tick();
  expect(calls[0].body).toEqual({if_rev: 3});
  expect(names(root)).toContain("Approve");
  press(root, "Approve");
  await tick();
  expect(calls[1].body).toEqual({if_rev: 4});
});

test("a member who is not the owner or an admin gets no buttons", async () => {
  const {root} = await listed(pending({may_decide: false}));
  expect(names(root)).not.toContain("Approve");
  expect(names(root)).not.toContain("Reject");
  expect(root.textContent).toContain("The owner or an admin of the project decides.");
});

test("the Request card shows the issue link and author for an issue Request only", () => {
  const card = issueInfo({issue_url: "https://github.com/acme/web/issues/12", issue_number: 12, issue_author: "stranger", approval: "none"});
  expect(card.textContent).toBe("Issue #12 · by stranger");
  expect(card.querySelector("a").href).toBe("https://github.com/acme/web/issues/12");
  expect(issueInfo({issue_url: null, issue_number: null, issue_author: null})).toBeNull();
  expect(issueInfo({})).toBeNull();
  const odd = issueInfo({issue_url: "javascript:alert(1)", issue_number: 1, issue_author: "x"});
  expect(odd.querySelector("a")).toBeNull();
});
