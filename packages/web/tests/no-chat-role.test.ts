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
import {readFileSync} from "node:fs";
plugin({name: "no-chat-role-modules", setup(build) {
  build.onResolve({filter: /route-text\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/route-text.ts"}));
  build.onResolve({filter: /worker-ui\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/worker-ui.ts"}));
  build.onResolve({filter: /worker-intake\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/worker-intake.ts"}));
}});
const {team} = await import("../assets/work/team.mjs");
const {projectTeamSettings} = await import("../assets/work/worker-settings.ts");
const {roles} = await import("../assets/work/worker-ui.ts");
const {cleanDrafts} = await import("./clean-drafts.ts");

class Element {
  children: any[] = []; attributes: any = {}; dataset: any = {}; style: any = {}; handlers: any = {};
  value = ""; hidden = false; className = ""; placeholder = ""; disabled = false; options: any[] = [];
  constructor(public tagName: string) {}
  append(...nodes: any[]) { this.children.push(...nodes.filter(n => n != null)); }
  replaceChildren(...nodes: any[]) { this.children = []; this.append(...nodes); }
  setAttribute(k: string, v: any) { this.attributes[k] = v; }
  addEventListener(k: string, fn: any) { this.handlers[k] = fn; }
  add(o: any) { this.options.push(o); }
  get textContent(): string { return this.children.map(n => n instanceof Element ? n.textContent : String(n)).join(""); }
  set textContent(v: string) { this.children = [v]; }
}
const all = (n: any): any[] => [n, ...n.children.filter((v: any) => v instanceof Element).flatMap(all)];
const old = (globalThis as any).document;
beforeEach(() => {
  cleanDrafts();
  (globalThis as any).document = {createElement: (t: string) => new Element(t)};
  (globalThis as any).Option = class { constructor(public text: string, public value: string) {} };
});
afterEach(() => { (globalThis as any).document = old; });

const seats = [
  {role: "builder", key: "b", agent: "builder", state: "Worker connected", method: "Runner"},
  {role: "chat", key: "c", agent: "talker", state: "Reported", method: "Host"},
];

test("the Team screen shows no chat role card and offers no chat role, though a seat reports it", async () => {
  const root = await team({api: async () => ({places: [], seats}), scope: "/v1/projects/p", project: "p",
    link: () => "#", readSignal: undefined});
  const text = root.textContent;
  expect(text).not.toContain("Answers in chat");
  expect(text).not.toContain("talker");
  expect(text).toContain("builder");
  const select = all(root).find(v => v.attributes["aria-label"] === "Work role");
  expect(select.options.map((o: any) => o.value)).toEqual(["coordinator", "builder", "reviewer", "queue"]);
});

test("machine settings do not list or offer the chat role, and a chat role in the data does not break them", async () => {
  expect(roles).not.toContain("chat");
  const calls: string[] = [];
  const root = await projectTeamSettings({scope: "/projects/p", role: "admin", api: async (p: string) => {
    calls.push(p);
    return {mode: "team", repo: {name: "web", url: "/r", base: "main"}, available_workers: [{id: "w1", name: "Mac", report: {templates: ["basic"]}}],
      roles: [{role: "build", agent: "b1"}, {role: "chat", agent: "talker", principal_id: "p9"}]};
  }});
  const text = root.textContent;
  expect(text).toContain("Builds");
  expect(text).not.toContain("Answers in chat");
  expect(text).not.toContain("talker");
  const labels = all(root).map(v => v.attributes["aria-label"]).filter(Boolean);
  expect(labels.some((l: string) => /chat/.test(l))).toBe(false);
});

test("the manifest description does not mention chats", () => {
  const manifest = JSON.parse(readFileSync(import.meta.dir + "/../assets/work/manifest.webmanifest", "utf8"));
  expect(manifest.description).not.toMatch(/chats/i);
});
