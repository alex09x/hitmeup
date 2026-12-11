/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Project settings › Chain: the rules list, add, change, delete, the depth
// limit and a refused rule; and the chain lines on Request and group cards.
import "./public-modules.ts";
import {test, expect, beforeEach, afterEach} from "bun:test";
import {installDom} from "./fake-dom.ts";
import {route, link} from "../assets/work/data.mjs";
import {chainLines} from "../assets/work/chain-lines.mjs";
import {drawDetail} from "../assets/work/detail.mjs";
import {drawBoard} from "../assets/work/board.mjs";
const {chainSettings} = await import("../assets/work/chain-rules.ts");

let page: ReturnType<typeof installDom>;
beforeEach(() => { page = installDom(); });
afterEach(() => page.restore());
const all = (n: any): any[] => [n, ...n.descendants()];
const button = (n: any, text: string) => all(n).find(v => v.tagName === "BUTTON" && v.textContent === text);
const field = (n: any, label: string) => all(n).find(v => v.getAttribute("aria-label") === label);
const rules = (n: any) => all(n).filter(v => v.dataset.key?.startsWith("rule:"));

/** A project alpha with a stored rule list, the depth limit and the links. */
function server(may: boolean, initial: any[] = []) {
  const state: Record<string, any> = {chain_rules: initial, chain_depth_max: 5};
  const calls: any[] = [];
  const view = () => ({may_edit: may, items: Object.keys(state).map(key => ({key, value: state[key]}))});
  const api = async (path: string, o: any = {}) => {
    calls.push([path, o.method || "GET", o.body]);
    if (path === "/projects/alpha/links") return {items: [
      {alias: "beta", state: "active"}, {alias: "gamma", state: "active"}, {alias: "old", state: "revoked"}]};
    if (o.method === "PUT") {
      if (o.body.value?.some?.((r: any) => r.text.includes("{nope}"))) throw new Error("`chain_rules`: `text` has unknown placeholders: {nope}.");
      state[path.split("/settings/")[1]] = o.body.value;
    }
    return view();
  };
  return {api, calls, state};
}
const ctx = (s: ReturnType<typeof server>) => ({api: s.api, scope: "/projects/alpha"});
const stored = {id: "rule-1", event: "request_done", link: "beta", text: "Archive {request}: {result}"};

test("a project with no rules shows an empty list and says nothing is sent", async () => {
  const root = await chainSettings(ctx(server(true)));
  expect(rules(root).length).toBe(0);
  expect(root.textContent).toContain("No rules. Nothing is sent to other projects without rules.");
  expect(root.textContent).toContain("{tag}");
  expect(root.textContent).toContain("{result}");
});

test("a rule is listed, changed and deleted; the target offers the active links only", async () => {
  const s = server(true, [stored]);
  const root = await chainSettings(ctx(s));
  expect(rules(root).length).toBe(1);
  const target = field(root, "Target project");
  expect(target.value).toBe("beta");
  expect(target.descendants().map((o: any) => o.value)).toEqual(["beta", "gamma"]);
  (field(root, "Request text") as any).value = "Archive {request} at {tag}";
  (target as any).value = "gamma";
  await (button(root, "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/alpha/settings/chain_rules", "PUT",
    {value: [{id: "rule-1", event: "request_done", link: "gamma", text: "Archive {request} at {tag}"}]}]);
  expect((field(root, "Request text") as any).value).toBe("Archive {request} at {tag}");
  await (button(root, "Delete") as any).dispatch("click");
  expect(s.calls.at(-1)![2]).toEqual({value: []});
  expect(root.textContent).toContain("Nothing is sent to other projects without rules");
});

test("an added rule is saved with a new id and the chosen event", async () => {
  const s = server(true, [stored]);
  const root = await chainSettings(ctx(s));
  await (button(root, "Add a rule") as any).dispatch("click");
  expect(rules(root).length).toBe(2);
  const draft = rules(root)[1];
  (all(draft).find(v => v.getAttribute("aria-label") === "Event") as any).value = "group_release_published";
  (all(draft).find(v => v.getAttribute("aria-label") === "Request text") as any).value = "Publish {tag} {release_url}";
  await (button(draft, "Save") as any).dispatch("click");
  const sent = s.calls.at(-1)![2].value;
  expect(sent.length).toBe(2);
  expect(sent[1]).toEqual({id: "rule-2", event: "group_release_published", link: "beta", text: "Publish {tag} {release_url}"});
});

test("a refused rule shows the server's error text and changes nothing", async () => {
  const s = server(true, [stored]);
  const root = await chainSettings(ctx(s));
  (field(root, "Request text") as any).value = "Do {nope}";
  await (button(root, "Save") as any).dispatch("click");
  expect(root.textContent).toContain("`text` has unknown placeholders: {nope}");
  expect(s.state.chain_rules).toEqual([stored]);
});

test("the depth limit is saved as a whole number and a refusal is shown", async () => {
  const s = server(true);
  const root = await chainSettings(ctx(s));
  const input = field(root, "Deepest chain") as any;
  expect(input.value).toBe("5");
  input.value = "2.5";
  const n = s.calls.length;
  await (button(root, "Save") as any).dispatch("click");
  expect(s.calls.length).toBe(n);
  expect(root.textContent).toContain("whole number");
  input.value = "7";
  await (button(root, "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/alpha/settings/chain_depth_max", "PUT", {value: 7}]);
});

test("a person without the right reads the rules and has no controls", async () => {
  const root = await chainSettings(ctx(server(false, [stored])));
  expect(root.textContent).toContain("Archive {request}: {result}");
  expect(root.textContent).toContain("to beta");
  expect(all(root).some(v => ["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(v.tagName))).toBe(false);
  expect(root.textContent).toContain("Only an owner or an admin");
});

test("the Chain tab has its address", () => {
  expect(link({view: "settings", project: "alpha", tab: "chain"})).toBe("/app/p/alpha/settings/chain");
  expect(route("/app/p/alpha/settings/chain")).toEqual({view: "settings", project: "alpha", tab: "chain"});
});

test("a card shows each chain line: target, state of the ask, result or stop reason", () => {
  expect(chainLines([])).toBeNull();
  expect(chainLines(undefined)).toBeNull();
  const node = chainLines([
    {rule: "rule-1", project: "beta", request: "beta/R-3", state: "sent", lines: [{kind: "sent", text: "Sent to beta: archive R-1."}]},
    {rule: "rule-2", project: "gamma", request: null, state: "done", lines: [{kind: "done", text: "Published the page."}]},
    {rule: "rule-3", project: "beta", request: null, state: "stopped",
      lines: [{kind: "stopped", text: "The chain stopped at the limit: rule rule-3 would make a Request at depth 3, above chain_depth_max 2."}]},
  ]) as any;
  const text = node.textContent;
  expect(text).toContain("to beta · sent, waiting for the answer · beta/R-3");
  expect(text).toContain("Sent to beta: archive R-1.");
  expect(text).toContain("to gamma · done");
  expect(text).toContain("Published the page.");
  expect(text).toContain("to beta · stopped at the limit");
  expect(text).toContain("chain_depth_max 2");
  expect(all(node).filter(v => v.dataset.rule).map(v => v.dataset.state)).toEqual(["sent", "done", "stopped"]);
});

const cardLines = [
  {rule: "rule-1", project: "beta", request: "beta/R-3", state: "sent", lines: [{kind: "sent", text: "Sent to beta: archive R-1."}]},
  {rule: "rule-3", project: "gamma", request: null, state: "stopped",
    lines: [{kind: "stopped", text: "The chain stopped at the limit: rule rule-3 would make a Request at depth 3, above chain_depth_max 2."}]},
];

test("a Request page draws the chain lines the server returns", async () => {
  const obj = {id: "r1", code: "alpha-1", name: "alpha-1", title: "Release notes", state: "done", rev: 3, may_post: true,
    text: "Do it", comments: [], thread: [], tickets: [], chain: cardLines};
  const c: any = {project: "alpha", request: "alpha-1", scope: "/projects/alpha", role: null,
    signal: new AbortController().signal, refresh: async () => {}, link: () => "#", api: async () => obj};
  const root = await drawDetail(c);
  page.body.append(root);
  expect(root.textContent).toContain("Sent to other projects");
  expect(root.textContent).toContain("to beta · sent, waiting for the answer · beta/R-3");
  expect(root.textContent).toContain("Sent to beta: archive R-1.");
  expect(root.textContent).toContain("to gamma · stopped at the limit");
  expect(root.textContent).toContain("chain_depth_max 2");
});

test("a group card on the board draws the chain lines the server returns", () => {
  const g = {id: "id-g1", code: "g1", state: "approved", reason: "same area", rev: 1, requests: [], chain: cardLines};
  const ctx: any = {project: "alpha", scope: "/projects/alpha", waits: [], link, signal: new AbortController().signal,
    refresh: () => {}, api: async () => ({})};
  const root = drawBoard(ctx, {requests: [], planner_places: ["dev"], work_group_hints: [], request_groups: [g],
    groups_need_approval: false, may_manage_groups: true}, ["dev"]);
  page.body.append(root);
  const card = root.querySelector("[data-group='g1']");
  expect(card.textContent).toContain("to beta · sent, waiting for the answer · beta/R-3");
  expect(card.textContent).toContain("to gamma · stopped at the limit");
  expect(card.textContent).toContain("chain_depth_max 2");
});
