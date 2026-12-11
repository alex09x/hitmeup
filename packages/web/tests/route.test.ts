/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {test, expect, beforeEach, afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name: "route-public-modules", setup(build) {
  build.onResolve({filter: /route-text\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/route-text.ts"}));
}});
const {routeText, routeShort, offersText, entryText, activityLines, usageText, amountText, machineText, lastLine, since} = await import("../assets/work/route-text.ts");
const {team} = await import("../assets/work/team.mjs");
const {route: appRoute, link: appLink} = await import("../assets/work/data.mjs");

class Element {
  children: any[] = []; attributes: any = {}; dataset: any = {}; style: any = {};
  value = ""; hidden = false; className = ""; placeholder = "";
  constructor(public tagName: string) {}
  append(...nodes: any[]) { this.children.push(...nodes.filter(n => n != null)); }
  replaceChildren(...nodes: any[]) { this.children = []; this.append(...nodes); }
  setAttribute(k: string, v: any) { this.attributes[k] = v; }
  add() {}
  get textContent(): string { return this.children.map(n => n instanceof Element ? n.textContent : String(n)).join(""); }
  set textContent(v: string) { this.children = [v]; }
}
const old = (globalThis as any).document;
beforeEach(() => {
  (globalThis as any).document = {createElement: (t: string) => new Element(t)};
  (globalThis as any).Option = class { constructor(public text: string, public value: string) {} };
});
afterEach(() => { (globalThis as any).document = old; });

const route = {summary: "claude claude-sonnet-5-5, effort medium, chosen by Jev (confidence 0.77)",
  quota: {weekly_left: 0.41}};
const offers = [{name: "haiku", id: "claude-haiku-5-5", price: {input_micros: 100000, output_micros: 500000}},
  {name: "opus", id: "claude-opus-5-5", price: {input_micros: 4000000, output_micros: 20000000}}];

test("a route reads as the model, who chose it and the week left", () => {
  expect(routeText(route)).toBe("claude claude-sonnet-5-5, effort medium, chosen by Jev (confidence 0.77) · 41 % of the week left");
  expect(routeText({summary: "codex gpt-6-luna, effort medium, recipe default", why: "Jev did not answer: no TypeSafe key"}))
    .toBe("codex gpt-6-luna, effort medium, recipe default: Jev did not answer: no TypeSafe key");
  expect(routeText(null)).toBe("");
  expect(offersText(offers)).toBe("haiku $0.1 / $0.5 · opus $4 / $20");
});

test("a Run's line names its model, effort and who chose it in a few words", () => {
  expect(routeShort({model: "claude-sonnet-5-5", effort: "medium", source: "jev", confidence: 0.61})).toBe("sonnet-5-5 medium, Jev 61 %");
  expect(routeShort({model: "gpt-6-luna", effort: null, source: "default"})).toBe("gpt-6-luna, default");
  expect(routeShort(null)).toBe("");
});

test("the Team shows the last Run's model and the models with their prices", async () => {
  const data = {places: [], seats: [{role: "builder", key: "b", agent: "builder", state: "Worker connected",
    method: "Runner", family: "anthropic", models: offers,
    last: {item: null, purpose: "build", state: "done", route}}]};
  const root = await team({api: async () => data, scope: "/v1/projects/p", project: "p",
    link: () => "#", readSignal: undefined});
  const text = root.textContent;
  expect(text).toContain("Models it may choose" + "haiku $0.1 / $0.5 · opus $4 / $20");
  expect(text).toContain("Model of the last Run · claude claude-sonnet-5-5, effort medium, chosen by Jev (confidence 0.77) · 41 % of the week left");
});

test("the Team labels only the selected checks as full test only", async () => {
  const data = {places: [], seats: [], profiles: [
    {name: "web", rev: 2, checks: [["bun", "test"], ["bun", "run", "check"]], full_only: [1]},
  ]};
  const root = await team({api: async () => data, scope: "/v1/projects/p", project: "p",
    link: () => "#", readSignal: undefined});
  const panel = root.children.find((node: Element) => node.dataset.key?.startsWith("check-profiles:"));
  expect(panel.textContent).toContain("web · revision 2");
  const list = panel.children.find((node: Element) => node.tagName === "ul");
  expect(list.children.map((node: Element) => node.textContent)).toEqual([
    "'bun' 'test'", "'bun' 'run' 'check' · Full test only",
  ]);
});

test("a worker team's seat says Jev picks the model, not the recipe it was set up with", async () => {
  const data = {places: [], seats: [{role: "builder", key: "b", agent: "codex-builds", state: "Worker connected",
    method: "Runner", family: "openai", worker_managed: true, provider: {tool: "codex", model: "gpt-6.1-terra"},
    provider_source: "worker_recipe", last: {item: null, purpose: "build", state: "done", route}}]};
  const root = await team({api: async () => data, scope: "/v1/projects/p", project: "p",
    link: () => "#", readSignal: undefined});
  const text = root.textContent;
  expect(text).toContain("Tool and model" + "Chosen by Jev for each Run");
  expect(text).not.toContain("Configured on the machine");
  expect(text).not.toContain("codex · gpt-6.1-terra");
  expect(text).not.toContain("Model family");
  // What really ran is still said.
  expect(text).toContain("Model of the last Run · claude claude-sonnet-5-5");
});

test("a Run's activity reads as its entries, or says that there is none", () => {
  expect(entryText({n: 3, at: 1, kind: "edit", title: "src/main.rs", state: "done"})).toBe("edit src/main.rs (done)");
  expect(entryText(null)).toBe("");
  const a = activityLines({source: "claude_stream", total: 250,
    entries: [{n: 249, at: 0, kind: "command", title: "cargo test", state: "running"}]});
  expect(a!.heading).toBe("Activity · 250 entries, the last 1 shown");
  expect(a!.lines[0]).toEndWith(" · command cargo test (running)");
  expect(activityLines({source: "none", entries: [], total: 0})!.heading)
    .toBe("Activity · none: its program gives no event stream");
  expect(activityLines(null)).toBeNull();
});

test("a Run's usage reads as tokens and, when the agent gave one, a cost", () => {
  expect(usageText({used: 12345, size: 200000, cost: {amount: 0.45, currency: "USD"}}))
    .toBe("Context 12,345 of 200,000 tokens · cost 0.45 USD");
  expect(usageText({used: 100, size: 1000, cost: {amount: 0.123456, currency: "EUR"}}))
    .toBe("Context 100 of 1,000 tokens · cost 0.1235 EUR");
  expect(usageText({used: 100, size: 1000})).toBe("Context 100 of 1,000 tokens");
  expect(usageText({used: 100, size: 1000, cost: null})).toBe("Context 100 of 1,000 tokens");
  expect(usageText({used: 0, size: 1000})).toBe("Context 0 of 1,000 tokens");
  expect(usageText(null)).toBe("");
  expect(usageText(undefined)).toBe("");
  expect(usageText({})).toBe("");
});

test("a small cost is not shown as zero", () => {
  expect(usageText({used: 1, size: 10, cost: {amount: 0.00004, currency: "USD"}}))
    .toBe("Context 1 of 10 tokens · cost 0.00004 USD");
  expect(amountText(0.0000008)).toBe("0.0000008");
  expect(amountText(0.0000123456)).toBe("0.00001235");
  expect(amountText(0.1 + 0.2)).toBe("0.3");
  expect(amountText(1.5e-13)).toBe("1.5e-13");
  expect(amountText(0)).toBe("0");
  expect(amountText(2)).toBe("2");
  expect(amountText(1000000)).toBe("1000000");
});

test("a machine line says how many agents work, the limits and a guard", () => {
  expect(machineText({name: "studio", running: 3, max: 10, tools: {claude: 10, codex: 10}}))
    .toBe("studio · 3 of 10 agents working · claude up to 10 · codex up to 10");
  expect(machineText({name: null, running: 0, max: 4, blocked: "only 8.0 GB free"}))
    .toBe("A machine · 0 of 4 agents working · no new work: only 8.0 GB free");
  expect(machineText(null)).toBe("");
});

test("a card shows how long a Run runs and the last line of its command's output", () => {
  expect(lastLine("… earlier output dropped\ncompiling\nrunning 3 tests\n\n")).toBe("running 3 tests");
  expect(lastLine(null)).toBe("");
  const t0 = 1_796_000_000_000;
  expect(since(t0, t0 + 12_000)).toBe("for 12 s");
  expect(since(t0, t0 + 3 * 60_000 + 5_000)).toBe("for 3 min 5 s");
  expect(since(t0, t0 + 65 * 60_000)).toBe("for 1 h 5 min");
  expect(since(null, t0)).toBe("");
});

test("others than the machine's owner see the count of this project's Runs", () => {
  expect(machineText({name: null, running: 2, max: 10, project_only: true}))
    .toBe("A machine · 2 of 10 agents working on this project");
});

test("project settings without a tab opens the team tab", async () => {
  const {route: parse} = await import("../assets/work/data.mjs");
  const team = {view: "settings", project: "orchard-lab", tab: "team"};
  expect(parse("/app/p/orchard-lab/settings")).toEqual(team);
  expect(parse("/app/p/orchard-lab/settings/")).toEqual(team);
  for (const tab of ["team", "work", "rules", "people"])
    expect(parse(`/app/p/orchard-lab/settings/${tab}`)).toEqual({view: "settings", project: "orchard-lab", tab});
  expect(parse("/app/p/orchard-lab/settings/nope")).toEqual({view: "missing"});
});

test("/app/settings is the global defaults page and /app/account/defaults still works", () => {
  expect(appRoute("/app/settings")).toEqual({view: "settings", tab: "defaults"});
  expect(appRoute("/app/account/defaults")).toEqual({view: "settings", tab: "defaults"});
  expect(appLink({view: "settings", tab: "defaults"})).toBe("/app/settings");
  expect(appRoute("/app/settings/x")).toEqual({view: "missing"});
});
